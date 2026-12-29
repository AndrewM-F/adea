// Chat UI over a harness running in its own terminal, for harnesses whose TUI is a client of the
// harness's OWN local server: Codex and OpenCode. Chat follows the session the TUI runs by asking
// that server, as one more client of it, for the session's events; native-transcript.ts does the
// same for the harnesses that keep an append-only log (Claude Code, Pi).
//
// - Codex 0.176: the TUI talks to Codex's app-server, a daemon Codex starts itself and shares
//   between its TUIs, listening on `<CODEX_HOME or ~/.codex>/app-server-control/app-server-control.sock`
//   (WebSocket over that socket, JSON-RPC). Every client is told `thread/started` for each new
//   thread; a client that calls `thread/resume` on a thread then gets its `item/*` and `turn/*`
//   notifications too. The TUI's thread is the first top-level, non-ephemeral thread started in
//   the run's folder once the run starts. Checked against codex-cli 0.176.0 with its TUI.
// - OpenCode 1.19: the TUI serves its own HTTP server, on the port `--port` names, behind HTTP
//   basic auth when `OPENCODE_SERVER_PASSWORD` is set; `GET /event` streams every event
//   (`session.created`, `message.updated`, `message.part.updated`, `message.part.delta`,
//   `session.idle`, ...). The host picks the port and a fresh password for each launch and keeps
//   both to itself. Checked against opencode 1.19.6.
//
// Only the person's own harness on their own machine is asked, over its local socket or loopback,
// with no credential of the harness's: the server is the one the harness's own UI uses. Nothing is
// sent anywhere else, and Adea only reads: it never starts or answers a turn here (chat types
// into the TUI). The exceptions are a steer the person sends (adea#451), Codex's own
// `turn/steer`, and a stop (adea#446), Codex's own `turn/interrupt`: both are bound to the turn id
// this follower saw running, never keystrokes in the TUI. OpenCode's own permission reply, question
// reply and `abort` are the same. What the servers say becomes the same ACP-shaped updates the log
// readers produce (native-transcript.ts), recorded as canonical events with `source: 'native'`.
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type {
  RuntimeQuestion,
  RuntimeQuestionAnswer,
} from '../../../../../../packages/types/src/dev-runtime-interactions'
import type { NativeTranscriptItem } from './native-transcript'
import { connectLocalWebSocket, type LocalWebSocket } from './ws-unix'
import { isRecord } from '../../is-record'

type Json = Record<string, unknown>

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

/** An id safe to key events by: no control characters or spaces, bounded. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/

type NativeSessionFollower = Readonly<{ stop(): Promise<void> }>

/** What Codex answered to a `turn/steer` (adea#451). */
type CodexSteerResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; failure: 'turn_ended' | 'turn_mismatch' | 'refused' | 'ambiguous' }>

/** A followed Codex thread that also takes a correction for its running turn. */
export type CodexAppServerFollower = NativeSessionFollower &
  Readonly<{
    /** The turn Codex reported running on the followed thread; absent between turns. */
    activeTurnId(): string | undefined
    /**
     * `turn/steer` on the followed thread, for exactly `expectedTurnId`. Carries the text only:
     * no model, sandbox or approval setting, so the turn keeps its own.
     */
    steer(input: {
      expectedTurnId: string
      text: string
      signal?: AbortSignal
    }): Promise<CodexSteerResult>
    /**
     * Stops the followed thread's running turn (`turn/interrupt`): the turn works in Codex's shared
     * app-server, so ending the TUI alone would leave it running. False when Codex did not take it;
     * true too when no turn runs.
     */
    interrupt(timeoutMs?: number): Promise<boolean>
  }>

/** How Codex words a steer for a turn that is not running (any more). */
const CODEX_NO_TURN =
  /no (active|running|in[- ]progress) turn|not (running|active|in progress)|already (completed|finished|ended)/i
const CODEX_TURN_MISMATCH = /expected.*turn|turn.*mismatch|does not match/i

/** Classifies a JSON-RPC error from `turn/steer`: nothing was taken in any of these cases. */
export function codexSteerFailure(message: string): 'turn_ended' | 'turn_mismatch' | 'refused' {
  if (CODEX_NO_TURN.test(message)) return 'turn_ended'
  if (CODEX_TURN_MISMATCH.test(message)) return 'turn_mismatch'
  return 'refused'
}

type FollowCallbacks = Readonly<{
  /** The session was found and is followed: chat may draw these events instead of the screen. */
  onFound?: () => void
  /** The harness's own id for the session the TUI runs, once known. */
  onConversation?: (id: string) => void
  onItem: (item: NativeTranscriptItem) => void
}>

const update = (value: Json): NativeTranscriptItem => ({ kind: 'update', update: value })

/**
 * Text streamed in pieces, then settled whole: each piece is emitted once, and the whole text
 * only adds what the pieces did not already say (or all of it, when no piece was seen).
 */
function streamedText() {
  const said = new Map<string, string>()
  return {
    piece(id: string, piece: string): string | undefined {
      if (!piece) return undefined
      said.set(id, (said.get(id) ?? '') + piece)
      return piece
    },
    whole(id: string, whole: string): string | undefined {
      const before = said.get(id) ?? ''
      said.set(id, whole)
      if (!whole) return undefined
      if (!before) return whole
      return whole.startsWith(before) && whole.length > before.length
        ? whole.slice(before.length)
        : undefined
    },
  }
}

// ---------------------------------------------------------------------------------------------
// Codex app-server

/** Where Codex's shared app-server listens for this person (the TUI's own daemon). */
export function codexControlSocket(
  env: Readonly<Record<string, string | undefined>>,
  home: string = homedir()
): string {
  const codexHome = env['CODEX_HOME'] || join(home, '.codex')
  return join(codexHome, 'app-server-control', 'app-server-control.sock')
}

/** Item types that are a tool the agent ran, drawn as a tool call. */
const CODEX_TOOL_ITEMS = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'dynamicToolCall',
  'collabAgentToolCall',
  'webSearch',
  'imageView',
  'imageGeneration',
])

function codexToolTitle(item: Json): string {
  switch (item['type']) {
    case 'commandExecution':
      return 'Shell'
    case 'fileChange':
      return 'Edit'
    case 'webSearch':
      return 'WebSearch'
    case 'imageView':
      return 'ViewImage'
    case 'mcpToolCall':
    case 'dynamicToolCall':
    case 'collabAgentToolCall':
      return text(item['tool']) ?? String(item['type'])
    default:
      return String(item['type'])
  }
}

function codexToolInput(item: Json): unknown {
  switch (item['type']) {
    case 'commandExecution':
      return text(item['command']) ? { command: item['command'] } : undefined
    case 'fileChange': {
      const changes = Array.isArray(item['changes']) ? item['changes'] : []
      const paths = changes.flatMap((change) =>
        isRecord(change) && text(change['path']) ? [change['path'] as string] : []
      )
      return paths.length > 0 ? { paths } : undefined
    }
    case 'webSearch':
      return text(item['query']) ? { query: item['query'] } : undefined
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return item['arguments'] ?? undefined
    case 'collabAgentToolCall':
      return text(item['prompt']) ? { prompt: item['prompt'] } : undefined
    case 'imageView':
      return text(item['path']) ? { path: item['path'] } : undefined
    default:
      return undefined
  }
}

function codexToolOutput(item: Json): unknown {
  switch (item['type']) {
    case 'commandExecution': {
      const output = item['aggregatedOutput']
      const printed = typeof output === 'string' ? output : undefined
      // The code says why a command is marked as failed: `rg` ends with 1 when nothing matched.
      return typeof item['exitCode'] === 'number' && item['exitCode'] !== 0
        ? { exit_code: item['exitCode'], aggregated_output: printed ?? '' }
        : printed
    }
    case 'mcpToolCall':
      return isRecord(item['error'])
        ? (text(item['error']['message']) ?? item['error'])
        : (item['result'] ?? undefined)
    case 'dynamicToolCall':
      return item['contentItems'] ?? undefined
    default:
      return undefined
  }
}

/** The diffs of a file change, as ACP diff blocks (the producer records changed files). */
function codexDiffs(item: Json): Json[] | undefined {
  if (item['type'] !== 'fileChange' || !Array.isArray(item['changes'])) return undefined
  const blocks = item['changes'].flatMap((change): Json[] => {
    if (!isRecord(change) || !text(change['path'])) return []
    const kind = isRecord(change['kind']) ? change['kind']['type'] : undefined
    if (kind === 'delete') return []
    return [
      {
        type: 'diff',
        path: change['path'],
        ...(kind === 'add' ? {} : { oldText: '' }),
        newText: '',
      },
    ]
  })
  return blocks.length > 0 ? blocks : undefined
}

function codexUserText(item: Json): string | undefined {
  const content = Array.isArray(item['content']) ? item['content'] : []
  const said = content
    .flatMap((part) =>
      isRecord(part) && part['type'] === 'text' && typeof part['text'] === 'string'
        ? [part['text']]
        : []
    )
    .join('\n')
    .trim()
  return said || undefined
}

const CODEX_TURN_END: Readonly<Record<string, string>> = {
  completed: 'end_turn',
  interrupted: 'cancelled',
  failed: 'error',
}

export type CodexThreadMapper = Readonly<{
  /** One notification about the followed thread. */
  notification(method: string, params: Json): NativeTranscriptItem[]
  /** A thread as `thread/resume` returns it: what was already said, for catching up. */
  history(thread: Json): NativeTranscriptItem[]
}>

export function createCodexThreadMapper(): CodexThreadMapper {
  const streamed = streamedText()
  const started = new Set<string>()
  const ended = new Set<string>()

  const itemStarted = (item: Json): NativeTranscriptItem[] => {
    const id = item['id']
    if (typeof id !== 'string' || !ID.test(id) || !CODEX_TOOL_ITEMS.has(String(item['type'])))
      return []
    if (started.has(id)) return []
    started.add(id)
    const input = codexToolInput(item)
    return [
      update({
        sessionUpdate: 'tool_call',
        toolCallId: id,
        title: codexToolTitle(item),
        status: 'in_progress',
        ...(input !== undefined ? { rawInput: input } : {}),
      }),
    ]
  }

  const itemCompleted = (item: Json): NativeTranscriptItem[] => {
    const id = item['id']
    if (typeof id !== 'string' || !ID.test(id)) return []
    const type = item['type']
    if (type === 'userMessage') {
      const said = codexUserText(item)
      return said !== undefined ? [{ kind: 'user', id, text: said }] : []
    }
    if (type === 'agentMessage') {
      const rest = streamed.whole(id, typeof item['text'] === 'string' ? item['text'] : '')
      return rest
        ? [
            update({
              sessionUpdate: 'agent_message_chunk',
              messageId: id,
              content: { type: 'text', text: rest },
            }),
          ]
        : []
    }
    if (!CODEX_TOOL_ITEMS.has(String(type)) || ended.has(id)) return []
    ended.add(id)
    const status = item['status']
    const failed =
      status === 'failed' ||
      status === 'declined' ||
      (type === 'dynamicToolCall' && item['success'] === false)
    const output = codexToolOutput(item)
    const diffs = codexDiffs(item)
    const duration = item['durationMs']
    return [
      ...itemStarted(item),
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: id,
        status: failed ? 'failed' : 'completed',
        ...(output !== undefined ? { rawOutput: output } : {}),
        ...(diffs ? { content: diffs } : {}),
        ...(typeof duration === 'number' ? { durationMs: duration } : {}),
      }),
    ]
  }

  const turnEnded = (turn: Json): NativeTranscriptItem[] => {
    const stopReason = CODEX_TURN_END[String(turn['status'])]
    if (!stopReason) return []
    const error = isRecord(turn['error']) ? text(turn['error']['message']) : undefined
    return [
      update({
        sessionUpdate: 'prompt_response',
        stopReason,
        ...(stopReason === 'error' && error ? { errorMessage: error } : {}),
      }),
    ]
  }

  return {
    notification(method, params) {
      switch (method) {
        case 'item/started':
          return isRecord(params['item']) ? itemStarted(params['item']) : []
        case 'item/completed':
          return isRecord(params['item']) ? itemCompleted(params['item']) : []
        case 'item/agentMessage/delta': {
          const id = params['itemId']
          const delta = params['delta']
          if (typeof id !== 'string' || !ID.test(id) || typeof delta !== 'string') return []
          const piece = streamed.piece(id, delta)
          return piece
            ? [
                update({
                  sessionUpdate: 'agent_message_chunk',
                  messageId: id,
                  content: { type: 'text', text: piece },
                }),
              ]
            : []
        }
        case 'turn/completed':
          return isRecord(params['turn']) ? turnEnded(params['turn']) : []
        default:
          return []
      }
    },
    history(thread) {
      const turns = Array.isArray(thread['turns']) ? thread['turns'] : []
      const items: NativeTranscriptItem[] = []
      for (const turn of turns) {
        if (!isRecord(turn)) continue
        for (const item of Array.isArray(turn['items']) ? turn['items'] : [])
          if (isRecord(item)) items.push(...itemCompleted(item))
        items.push(...turnEnded(turn))
      }
      return items
    },
  }
}

const NO_ROLLOUT = /no rollout/i

/**
 * Follows the thread a Codex TUI runs, through Codex's shared app-server: finds the TUI's thread
 * (or reopens the known one), subscribes to it, catches up on what it already said and then
 * reports each item as it happens. Retries quietly while the server is not up (the TUI starts it).
 */
export function followCodexAppServer(
  input: FollowCallbacks &
    Readonly<{
      socketPath: string
      /** The run's folder, as given and resolved: the TUI's thread starts in one of them. */
      cwds: readonly string[]
      /** When the run started (ms): an older thread is another session's. */
      since: number
      /** A thread already known (a resumed run, or the app restarted). */
      threadId?: string
      clientVersion?: string
      retryMs?: number
    }>
): CodexAppServerFollower {
  const retryMs = input.retryMs ?? 1_000
  /** The thread's running turn, as Codex reported it (adea#451). */
  let activeTurn: string | undefined
  let stopped = false
  let socket: LocalWebSocket | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let threadId = input.threadId
  let subscribed = false
  let found = false
  let nextId = 0
  const pending = new Map<number, (message: Json) => void>()
  const mapper = createCodexThreadMapper()

  const emit = (items: readonly NativeTranscriptItem[]) => {
    for (const item of items) input.onItem(item)
  }

  const request = (method: string, params: Json, then: (message: Json) => void) => {
    if (!socket) return
    const id = ++nextId
    pending.set(id, then)
    socket.send(JSON.stringify({ id, method, params }))
  }

  const subscribe = () => {
    if (!threadId || subscribed || !socket) return
    const thread = threadId
    request('thread/resume', { threadId: thread }, (message) => {
      if (thread !== threadId || subscribed) return
      const result = message['result']
      if (!isRecord(result) || !isRecord(result['thread'])) {
        const error = isRecord(message['error']) ? String(message['error']['message']) : ''
        // A thread with no turn yet has nothing to reopen: try again once it starts one.
        if (!NO_ROLLOUT.test(error)) retryLater()
        return
      }
      subscribed = true
      if (!found) {
        found = true
        input.onFound?.()
      }
      const turns = Array.isArray(result['thread']['turns']) ? result['thread']['turns'] : []
      const last = turns.at(-1)
      activeTurn =
        isRecord(last) && last['status'] === 'inProgress' && typeof last['id'] === 'string'
          ? last['id']
          : undefined
      emit(mapper.history(result['thread']))
    })
  }

  const isOurs = (thread: Json): boolean =>
    thread['ephemeral'] !== true &&
    !text(thread['parentThreadId']) &&
    !text(thread['attachedToThreadId']) &&
    typeof thread['cwd'] === 'string' &&
    input.cwds.includes(thread['cwd']) &&
    (typeof thread['createdAt'] !== 'number' || thread['createdAt'] * 1_000 >= input.since - 5_000)

  const onMessage = (raw: string) => {
    let message: unknown
    try {
      message = JSON.parse(raw)
    } catch {
      return
    }
    if (!isRecord(message)) return
    const method = message['method']
    if (typeof method !== 'string') {
      const id = message['id']
      const then = typeof id === 'number' ? pending.get(id) : undefined
      if (then) {
        pending.delete(id as number)
        then(message)
      }
      return
    }
    // A request from the server is for the client that started the turn (the TUI): not ours.
    if (message['id'] !== undefined) return
    const params = isRecord(message['params']) ? message['params'] : {}
    if (method === 'thread/started') {
      const thread = params['thread']
      if (!threadId && isRecord(thread) && typeof thread['id'] === 'string' && isOurs(thread)) {
        if (!ID.test(thread['id'])) return
        threadId = thread['id']
        input.onConversation?.(thread['id'])
        subscribe()
      }
      return
    }
    if (params['threadId'] !== threadId || !threadId) return
    const turn = isRecord(params['turn']) ? params['turn'] : undefined
    if (method === 'turn/started' && typeof turn?.['id'] === 'string') activeTurn = turn['id']
    if (method === 'turn/completed' && turn?.['id'] === activeTurn) activeTurn = undefined
    if (!subscribed) {
      // The thread now has a turn: it can be reopened.
      if (method === 'thread/status/changed' || method === 'turn/started') subscribe()
      return
    }
    emit(mapper.notification(method, params))
  }

  function retryLater(delay = retryMs) {
    if (stopped || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      if (!socket) connect()
      else subscribe()
    }, delay)
  }

  function connect() {
    if (stopped) return
    if (!existsSync(input.socketPath)) return retryLater()
    subscribed = false
    pending.clear()
    socket = connectLocalWebSocket(input.socketPath, {
      open: () => {
        request(
          'initialize',
          { clientInfo: { name: 'adea', title: 'ADEA', version: input.clientVersion ?? '0' } },
          () => {
            socket?.send(JSON.stringify({ method: 'initialized' }))
            subscribe()
          }
        )
      },
      message: onMessage,
      close: () => {
        socket = undefined
        subscribed = false
        // A reply that never came may or may not have been acted on.
        for (const [id, then] of pending) {
          pending.delete(id)
          then({ id, error: { message: 'connection closed before the reply' }, closed: true })
        }
        retryLater(Math.max(retryMs, 2_000))
      },
    })
  }

  connect()
  return {
    activeTurnId: () => (subscribed ? activeTurn : undefined),
    steer({ expectedTurnId, text: said, signal }) {
      const open = socket
      if (!open || !threadId || !subscribed || signal?.aborted)
        return Promise.resolve({ ok: false, failure: 'refused' })
      const thread = threadId
      return new Promise<CodexSteerResult>((resolve) => {
        const id = ++nextId
        const onAbort = () => {
          pending.delete(id)
          resolve({ ok: false, failure: 'ambiguous' })
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        pending.set(id, (message) => {
          signal?.removeEventListener('abort', onAbort)
          if (message['closed'] === true) return resolve({ ok: false, failure: 'ambiguous' })
          const result = message['result']
          if (isRecord(result)) {
            const took = result['turnId']
            return resolve(
              took === undefined || took === expectedTurnId
                ? { ok: true }
                : { ok: false, failure: 'ambiguous' }
            )
          }
          const error = isRecord(message['error']) ? String(message['error']['message'] ?? '') : ''
          resolve({ ok: false, failure: codexSteerFailure(error) })
        })
        open.send(
          JSON.stringify({
            id,
            method: 'turn/steer',
            params: { threadId: thread, input: [{ type: 'text', text: said }], expectedTurnId },
          })
        )
      })
    },
    interrupt(timeoutMs = 2_000) {
      const turnId = subscribed ? activeTurn : undefined
      const thread = threadId
      if (turnId === undefined || !thread) return Promise.resolve(true)
      return new Promise<boolean>((resolve) => {
        const giveUp = setTimeout(() => resolve(false), timeoutMs)
        request('turn/interrupt', { threadId: thread, turnId }, (message) => {
          clearTimeout(giveUp)
          const error = isRecord(message['error']) ? String(message['error']['message'] ?? '') : ''
          resolve(isRecord(message['result']) || CODEX_NO_TURN.test(error))
        })
      })
    },
    async stop() {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      const open = socket
      socket = undefined
      if (open && threadId && subscribed)
        open.send(
          JSON.stringify({ id: ++nextId, method: 'thread/unsubscribe', params: { threadId } })
        )
      open?.close()
    },
  }
}

// ---------------------------------------------------------------------------------------------
// OpenCode server

export type OpenCodeSessionMapper = Readonly<{
  /** One event from `GET /event` (its `type` and `properties`). */
  event(type: string, properties: Json): NativeTranscriptItem[]
  /** The messages of a session as `GET /session/:id/message` returns them, for catching up. */
  history(messages: readonly unknown[]): NativeTranscriptItem[]
}>

export function createOpenCodeSessionMapper(
  sessionId: () => string | undefined
): OpenCodeSessionMapper {
  const streamed = streamedText()
  const roles = new Map<string, string>()
  const textParts = new Set<string>()
  const users = new Set<string>()
  const started = new Set<string>()
  const ended = new Set<string>()
  const turnEnded = new Set<string>()

  const part = (value: Json): NativeTranscriptItem[] => {
    const id = value['id']
    const messageId = value['messageID']
    if (typeof id !== 'string' || !ID.test(id) || typeof messageId !== 'string') return []
    const role = roles.get(messageId)
    if (value['type'] === 'text') {
      if (value['synthetic'] === true || value['ignored'] === true) return []
      const whole = typeof value['text'] === 'string' ? value['text'] : ''
      if (role === 'user') {
        if (!whole.trim() || users.has(messageId) || !ID.test(messageId)) return []
        users.add(messageId)
        return [{ kind: 'user', id: messageId, text: whole.trim() }]
      }
      if (role !== 'assistant') return []
      textParts.add(id)
      const done = isRecord(value['time']) && value['time']['end'] !== undefined
      if (!done) return []
      const rest = streamed.whole(id, whole)
      return rest
        ? [
            update({
              sessionUpdate: 'agent_message_chunk',
              messageId: id,
              content: { type: 'text', text: rest },
            }),
          ]
        : []
    }
    if (value['type'] !== 'tool' || !isRecord(value['state'])) return []
    const callId = text(value['callID']) ?? id
    if (!ID.test(callId)) return []
    const state = value['state']
    const status = state['status']
    const items: NativeTranscriptItem[] = []
    if (
      !started.has(callId) &&
      (status === 'running' || status === 'completed' || status === 'error')
    ) {
      started.add(callId)
      items.push(
        update({
          sessionUpdate: 'tool_call',
          toolCallId: callId,
          ...(text(value['tool']) ? { title: value['tool'] } : {}),
          status: 'in_progress',
          ...(state['input'] !== undefined ? { rawInput: state['input'] } : {}),
        })
      )
    }
    if ((status === 'completed' || status === 'error') && !ended.has(callId)) {
      ended.add(callId)
      const output = status === 'error' ? state['error'] : state['output']
      const time = isRecord(state['time']) ? state['time'] : undefined
      const duration =
        time && typeof time['start'] === 'number' && typeof time['end'] === 'number'
          ? time['end'] - time['start']
          : undefined
      items.push(
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          status: status === 'error' ? 'failed' : 'completed',
          ...(output !== undefined ? { rawOutput: output } : {}),
          ...(duration !== undefined && duration >= 0 ? { durationMs: duration } : {}),
        })
      )
    }
    return items
  }

  /** An assistant message that ended: the turn's end when it stopped, failed or was cancelled. */
  const messageEnded = (info: Json): NativeTranscriptItem[] => {
    const id = info['id']
    if (typeof id !== 'string' || turnEnded.has(id)) return []
    const error = isRecord(info['error']) ? info['error'] : undefined
    const time = isRecord(info['time']) ? info['time'] : undefined
    if (error) {
      turnEnded.add(id)
      if (error['name'] === 'MessageAbortedError')
        return [update({ sessionUpdate: 'prompt_response', stopReason: 'cancelled' })]
      const data = isRecord(error['data']) ? error['data'] : undefined
      const said = text(data?.['message']) ?? text(error['name'])
      return [
        update({
          sessionUpdate: 'prompt_response',
          stopReason: 'error',
          ...(said ? { errorMessage: said } : {}),
        }),
      ]
    }
    // A step that called tools goes on in the next message; only a finished answer ends the turn.
    const finish = info['finish']
    if (time?.['completed'] === undefined || finish === 'tool-calls' || finish === undefined)
      return []
    turnEnded.add(id)
    return [
      update({
        sessionUpdate: 'prompt_response',
        stopReason: finish === 'length' ? 'max_tokens' : 'end_turn',
      }),
    ]
  }

  return {
    event(type, properties) {
      const current = sessionId()
      if (!current) return []
      if (type === 'message.updated') {
        const info = properties['info']
        if (!isRecord(info) || info['sessionID'] !== current || typeof info['id'] !== 'string')
          return []
        if (typeof info['role'] === 'string') roles.set(info['id'], info['role'])
        return info['role'] === 'assistant' ? messageEnded(info) : []
      }
      if (type === 'message.part.updated') {
        const value = properties['part']
        return isRecord(value) && value['sessionID'] === current ? part(value) : []
      }
      if (type === 'message.part.delta') {
        if (properties['sessionID'] !== current || properties['field'] !== 'text') return []
        const id = properties['partID']
        const delta = properties['delta']
        if (typeof id !== 'string' || !textParts.has(id) || typeof delta !== 'string') return []
        const piece = streamed.piece(id, delta)
        return piece
          ? [
              update({
                sessionUpdate: 'agent_message_chunk',
                messageId: id,
                content: { type: 'text', text: piece },
              }),
            ]
          : []
      }
      return []
    },
    history(messages) {
      const items: NativeTranscriptItem[] = []
      for (const message of messages) {
        if (!isRecord(message) || !isRecord(message['info'])) continue
        const info = message['info']
        if (info['sessionID'] !== sessionId() || typeof info['id'] !== 'string') continue
        if (typeof info['role'] === 'string') roles.set(info['id'], info['role'])
        for (const value of Array.isArray(message['parts']) ? message['parts'] : [])
          if (isRecord(value)) items.push(...part(value))
        if (info['role'] === 'assistant') items.push(...messageEnded(info))
      }
      return items
    },
  }
}

/** A free loopback port, for a harness server the host names before the harness starts. */
export function loopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('no loopback port'))))
    })
  })
}

/** OpenCode 1.x TUIs serve on the port `--port` names (checked against 1.19); later ones are unknown. */
export function openCodeServesOnPort(version: string | undefined): boolean {
  return version !== undefined && /^(?:opencode )?v?1\.\d+\.\d+/i.test(version.trim())
}

/** The variable each family reads its server password from, and the version its ACP mode uses it from. */
const ACP_SERVER_PASSWORD: Readonly<Record<string, readonly [string, number, number, number]>> = {
  opencode: ['OPENCODE_SERVER_PASSWORD', 1, 14, 34],
  // Kilo is built on OpenCode, with its own names and versions.
  kilo: ['KILO_SERVER_PASSWORD', 7, 4, 0],
}

/**
 * The variable that sets the password of the loopback server a family's ACP mode calls, for the
 * versions whose ACP mode uses it. The major version must match.
 */
export function acpServerPasswordVariable(
  family: string | undefined,
  version: string | undefined
): string | undefined {
  const known = family === undefined ? undefined : ACP_SERVER_PASSWORD[family]
  const found = /^(?:[a-z]+ )?v?(\d+)\.(\d+)\.(\d+)/i.exec(version?.trim() ?? '')
  if (!known || !found) return undefined
  const [name, major, minor, patch] = known
  const at = [Number(found[1]), Number(found[2]), Number(found[3])] as const
  const sends = at[0] === major && (at[1] > minor || (at[1] === minor && at[2] >= patch))
  return sends ? name : undefined
}

/** The `Authorization` header for an OpenCode server behind `OPENCODE_SERVER_PASSWORD`. */
export function openCodeAuthorization(password: string, username = 'opencode'): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
}

/**
 * Follows the session an OpenCode TUI runs through the server it serves on `port`: waits for the
 * server, finds the session (the one the run reopened, or the first top-level session created in
 * the run's folder), catches up on it and then reports each event as it happens.
 */
/** A permission OpenCode's TUI asks for, as a structured harness's `permission_request` update. */
type OpenCodePermission = Readonly<{
  sessionUpdate: 'permission_request'
  requestId: string
  toolCall: Json
}>

/** The tool kinds an approval's prompt has plain words for, by OpenCode's permission name. */
const OPENCODE_KINDS: Readonly<Record<string, string>> = {
  bash: 'execute',
  edit: 'edit',
  read: 'read',
  webfetch: 'fetch',
}

/** `permission.asked` (or an entry of `GET /permission`) in an approval's words. */
export function openCodePermission(asked: Json): OpenCodePermission | undefined {
  const id = text(asked['id'])
  const name = text(asked['permission'])
  if (!id || !ID.test(id) || !name) return undefined
  const metadata = isRecord(asked['metadata']) ? asked['metadata'] : {}
  const patterns = Array.isArray(asked['patterns'])
    ? asked['patterns'].filter((pattern): pattern is string => typeof pattern === 'string')
    : []
  const kind = OPENCODE_KINDS[name]
  const filepath = text(metadata['filepath'])
  const paths = filepath ? [filepath] : patterns
  const rawInput =
    kind === 'execute'
      ? { command: text(metadata['command']) ?? patterns.join(' ; ') }
      : kind === 'fetch'
        ? { url: text(metadata['url']) ?? patterns[0] }
        : patterns.length > 0
          ? { patterns }
          : {}
  return {
    sessionUpdate: 'permission_request',
    requestId: id,
    toolCall: {
      ...(kind ? { kind } : {}),
      title: name,
      ...(kind === 'edit' || kind === 'read' ? { locations: paths.map((path) => ({ path })) } : {}),
      rawInput,
    },
  }
}

/** Questions OpenCode's TUI asks the person, as a structured harness's `question_request` update. */
type OpenCodeQuestions = Readonly<{
  sessionUpdate: 'question_request'
  requestId: string
  questions: readonly RuntimeQuestion[]
}>

const QUESTIONS_MAX = 32
const words = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max

/**
 * `question.asked` (or an entry of `GET /question`) as the person's questions. Asked whole or not at
 * all: one that can't be shown here is left to the TUI. An option's id is its place in the list.
 */
export function openCodeQuestions(asked: Json): OpenCodeQuestions | undefined {
  const requestId = text(asked['id'])
  const listed = asked['questions']
  if (!requestId || !ID.test(requestId) || !Array.isArray(listed)) return undefined
  if (listed.length < 1 || listed.length > QUESTIONS_MAX) return undefined
  const questions: RuntimeQuestion[] = []
  for (const entry of listed) {
    const prompt = isRecord(entry) ? entry['question'] : undefined
    const offered = isRecord(entry) ? entry['options'] : undefined
    if (!words(prompt, 4096) || !Array.isArray(offered) || offered.length > QUESTIONS_MAX)
      return undefined
    const multiple = entry['multiple'] === true
    // The TUI takes the person's own words unless the question says not to.
    const own = entry['custom'] !== false
    const base = {
      id: `q${questions.length}`,
      prompt,
      // Its TUI sends a lone choice only with an answer. Of several, any may be left open.
      required: listed.length === 1 && !multiple,
    }
    if (offered.length === 0) {
      if (!own) return undefined
      questions.push({ ...base, kind: 'text' })
      continue
    }
    const options = offered.flatMap((option, position) => {
      const label = isRecord(option) ? option['label'] : undefined
      if (!words(label, 512)) return []
      const description = option['description']
      return [
        {
          id: `o${position}`,
          label,
          ...(words(description, 2048) ? { description } : {}),
        },
      ]
    })
    if (options.length < offered.length) return undefined
    questions.push({
      ...base,
      kind: 'choice',
      multiple,
      options,
      ...(own ? { allowText: true as const } : {}),
    })
  }
  return { sessionUpdate: 'question_request', requestId, questions }
}

/** The answers as OpenCode takes them: for each question, in order, the chosen labels or the text. */
export function openCodeAnswers(
  questions: readonly RuntimeQuestion[],
  answers: readonly RuntimeQuestionAnswer[]
): string[][] {
  return questions.map((question) => {
    const given = answers.find(({ questionId }) => questionId === question.id)
    if (!given || 'skipped' in given) return []
    if ('text' in given) return [given.text]
    return question.kind === 'choice'
      ? question.options.filter(({ id }) => given.optionIds.includes(id)).map(({ label }) => label)
      : []
  })
}

/** A followed OpenCode TUI, which can be stopped and what it asks the person answered from outside. */
export type OpenCodeServerFollower = NativeSessionFollower &
  Readonly<{
    /** Answers one held request, for this one time. False when the server no longer holds it. */
    answerPermission(requestId: string, decision: 'allow' | 'reject'): Readonly<{ ok: boolean }>
    /** Answers the questions of one held request, on the same terms. */
    answerQuestions(
      requestId: string,
      answers: readonly RuntimeQuestionAnswer[]
    ): Readonly<{ ok: boolean }>
    /**
     * Stops the running turn (`/session/<id>/abort`); the TUI stays. In its terminal Ctrl-C would
     * close it, and Esc has to be pressed twice. Whether the server took it.
     */
    interrupt(): Promise<boolean>
  }>

/** How often an answer the server did not take is sent again. */
const ANSWER_ATTEMPTS = 4

export function followOpenCodeServer(
  input: FollowCallbacks &
    Readonly<{
      port: number
      password: string
      cwds: readonly string[]
      sessionId?: string
      /** When the run started (ms): an older session in the folder is another one's. */
      since?: number
      retryMs?: number
      /** How long the server may take to answer a request before it is made again. */
      answerMs?: number
      fetch?: typeof fetch
      /** The TUI asks the person for a permission. Its server is this run's alone. */
      onPermission?: (update: OpenCodePermission) => void
      /** A request was answered, in the TUI or from here, or went away with its turn. */
      onPermissionClosed?: (requestId: string) => void
      /** The TUI asks the person something, and stops asking, on the same terms. */
      onQuestions?: (update: OpenCodeQuestions) => void
      onQuestionsClosed?: (requestId: string) => void
    }>
): OpenCodeServerFollower {
  const retryMs = input.retryMs ?? 1_000
  const doFetch = input.fetch ?? fetch
  const answerMs = input.answerMs ?? 5_000
  const within = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(answerMs)])
  const base = `http://127.0.0.1:${input.port}`
  /** The requests the server holds, as last heard. */
  const asked = new Set<string>()
  const askedQuestions = new Map<string, readonly RuntimeQuestion[]>()
  const headers = { authorization: openCodeAuthorization(input.password) }
  let sessionId = input.sessionId
  let found = false
  let stopped = false
  let abort: AbortController | undefined
  const mapper = createOpenCodeSessionMapper(() => sessionId)

  const emit = (items: readonly NativeTranscriptItem[]) => {
    for (const item of items) input.onItem(item)
  }

  const isOurs = (info: unknown): info is Json =>
    isRecord(info) &&
    typeof info['id'] === 'string' &&
    ID.test(info['id']) &&
    !text(info['parentID']) &&
    typeof info['directory'] === 'string' &&
    input.cwds.includes(info['directory'])

  const adopt = (id: string, signal: AbortSignal) => {
    sessionId = id
    input.onConversation?.(id)
    void catchUp(signal)
  }

  /** The TUI's session when it was made before the stream opened: the newest one since the run. */
  const findSession = async (signal: AbortSignal) => {
    try {
      const response = await doFetch(`${base}/session`, { headers, signal: within(signal) })
      if (!response.ok) return
      const sessions: unknown = await response.json()
      if (!Array.isArray(sessions) || sessionId) return
      const since = input.since ?? 0
      const ours = sessions
        .filter(isOurs)
        .map((info) => ({
          id: info['id'] as string,
          created: isRecord(info['time']) ? Number(info['time']['created']) : Number.NaN,
        }))
        .filter((info) => Number.isFinite(info.created) && info.created >= since - 5_000)
        .toSorted((left, right) => left.created - right.created)
      const first = ours[0]
      if (first && !sessionId) adopt(first.id, signal)
    } catch {
      // The live events still name it.
    }
  }

  const catchUp = async (signal: AbortSignal) => {
    if (!sessionId) return findSession(signal)
    if (!found) {
      found = true
      input.onFound?.()
    }
    try {
      const response = await doFetch(`${base}/session/${encodeURIComponent(sessionId)}/message`, {
        headers,
        signal: within(signal),
      })
      if (!response.ok) return
      const messages: unknown = await response.json()
      if (Array.isArray(messages)) emit(mapper.history(messages))
    } catch {
      // The live events still follow.
    }
  }

  const ask = (properties: Json) => {
    const request = openCodePermission(properties)
    if (!request || asked.has(request.requestId)) return
    asked.add(request.requestId)
    input.onPermission?.(request)
  }
  const closed = (requestId: unknown) => {
    if (typeof requestId === 'string' && asked.delete(requestId))
      input.onPermissionClosed?.(requestId)
  }

  const askQuestions = (properties: Json) => {
    const request = openCodeQuestions(properties)
    if (!request || askedQuestions.has(request.requestId)) return
    askedQuestions.set(request.requestId, request.questions)
    input.onQuestions?.(request)
  }
  const questionsClosed = (requestId: unknown) => {
    if (typeof requestId === 'string' && askedQuestions.delete(requestId))
      input.onQuestionsClosed?.(requestId)
  }

  /** The requests asked or answered while the stream was away. */
  const catchUpAsked = async (
    kind: 'permission' | 'question',
    known: Iterable<string>,
    signal: AbortSignal
  ) => {
    const [open, close] =
      kind === 'permission' ? [ask, closed] : ([askQuestions, questionsClosed] as const)
    // One asked while the server answers is not in its answer, and still waits.
    const before = [...known]
    try {
      const response = await doFetch(`${base}/${kind}`, {
        headers,
        signal: within(signal),
      })
      const held: unknown = response.ok ? await response.json() : undefined
      if (!Array.isArray(held)) return
      const ids = new Set(held.map((entry) => (isRecord(entry) ? entry['id'] : undefined)))
      for (const id of before) if (!ids.has(id)) close(id)
      for (const entry of held) if (isRecord(entry)) open(entry)
    } catch {
      // The live events still name the next one.
    }
  }

  const reply = async (request: string, body: Json) => {
    for (let attempt = 0; attempt < ANSWER_ATTEMPTS; attempt += 1) {
      if (stopped) break
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, retryMs * attempt))
      try {
        const response = await doFetch(`${base}/${request}/reply`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(answerMs),
        })
        await response.body?.cancel()
        // Not found: it was answered in the TUI meanwhile, and that answer stands.
        if (response.ok || response.status === 404) return
      } catch {
        // The server may be busy; the TUI still asks, so the answer is sent again.
      }
    }
  }

  const onEvent = (raw: string, signal: AbortSignal) => {
    let event: unknown
    try {
      event = JSON.parse(raw)
    } catch {
      return
    }
    if (!isRecord(event) || typeof event['type'] !== 'string') return
    const properties = isRecord(event['properties']) ? event['properties'] : {}
    if (event['type'] === 'session.created' && !sessionId) {
      const info = properties['info']
      if (isOurs(info)) adopt(info['id'] as string, signal)
      return
    }
    if (event['type'] === 'permission.asked') return ask(properties)
    if (event['type'] === 'permission.replied') return closed(properties['requestID'])
    if (event['type'] === 'question.asked') return askQuestions(properties)
    // Dismissed in the TUI, or stopped with its turn, a question is rejected.
    if (event['type'] === 'question.replied' || event['type'] === 'question.rejected')
      return questionsClosed(properties['requestID'])
    // A turn stopped in the TUI takes its request with it, unsaid.
    if (event['type'] === 'session.idle') {
      if (asked.size > 0) void catchUpAsked('permission', asked, signal)
      if (askedQuestions.size > 0) void catchUpAsked('question', askedQuestions.keys(), signal)
    }
    emit(mapper.event(event['type'], properties))
  }

  const run = async () => {
    let delay = retryMs
    for (;;) {
      if (stopped) return
      const attempt = new AbortController()
      abort = attempt
      const signal = abort.signal
      // OpenCode never answers a request that reached it while it was still starting.
      const unanswered = setTimeout(() => attempt.abort(), answerMs)
      try {
        const response = await doFetch(`${base}/event`, { headers, signal })
        clearTimeout(unanswered)
        if (response.ok && response.body) {
          delay = retryMs
          // Events missed while away (or before the stream opened) come from the session itself.
          await catchUp(signal)
          if (input.onPermission) void catchUpAsked('permission', asked, signal)
          if (input.onQuestions) void catchUpAsked('question', askedQuestions.keys(), signal)
          const decoder = new TextDecoder()
          let buffer = ''
          for await (const chunk of response.body) {
            buffer += decoder.decode(chunk, { stream: true })
            let at: number
            while ((at = buffer.indexOf('\n\n')) >= 0) {
              const block = buffer.slice(0, at)
              buffer = buffer.slice(at + 2)
              const data = block
                .split('\n')
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trimStart())
                .join('\n')
              if (data) onEvent(data, signal)
            }
            if (buffer.length > 8 * 1024 * 1024) break
          }
        }
      } catch {
        // Not up yet, or gone for now.
      } finally {
        clearTimeout(unanswered)
      }
      if (stopped) return
      await new Promise((resolve) => setTimeout(resolve, delay))
      delay = Math.min(delay * 2, 4_000)
    }
  }

  void run()
  return {
    answerPermission(requestId, decision) {
      if (stopped || !asked.delete(requestId)) return { ok: false }
      void reply(`permission/${encodeURIComponent(requestId)}`, {
        reply: decision === 'allow' ? 'once' : 'reject',
      })
      return { ok: true }
    },
    answerQuestions(requestId, answers) {
      const questions = askedQuestions.get(requestId)
      if (stopped || !questions || !askedQuestions.delete(requestId)) return { ok: false }
      void reply(`question/${encodeURIComponent(requestId)}`, {
        answers: openCodeAnswers(questions, answers),
      })
      return { ok: true }
    },
    async interrupt() {
      if (!sessionId) return true
      try {
        const response = await doFetch(`${base}/session/${encodeURIComponent(sessionId)}/abort`, {
          method: 'POST',
          headers,
          signal: AbortSignal.timeout(answerMs),
        })
        await response.body?.cancel()
        return response.ok
      } catch {
        return false
      }
    },
    async stop() {
      stopped = true
      abort?.abort()
    },
  }
}
