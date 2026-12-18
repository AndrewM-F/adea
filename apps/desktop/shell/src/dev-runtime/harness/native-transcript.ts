// Chat UI over a harness running in its own terminal (Agent TUI): the harness's OWN session log.
//
// Chat UI is a view of the session the harness runs in its terminal, not a second process. A
// harness that keeps an append-only log of its session on this machine writes every message, tool
// call and tool result there as it happens, so chat reads that log and draws it with Adea's
// components while the TUI keeps running underneath. Moving between Agent TUI and Chat UI never
// stops, restarts or forks the harness: both views follow the one process.
//
// Only the person's own files on their own machine are read, the way the harness's own `--resume`
// reads them. No credential, setting or network endpoint of the harness is touched, and nothing
// is sent anywhere: the lines become the same canonical events a structured lane produces
// (`turn.*`, `tool.*`), recorded with `source: 'native'`.
//
// Logs read (each checked against the CLI itself, Dec 10):
// - Claude Code 2.1: `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<cwd, every non-alphanumeric
//   character as "-">/<session id>.jsonl`. The host assigns the id (`--session-id`). Lines are
//   `{ type: 'user' | 'assistant', message, isSidechain, isMeta }` plus bookkeeping lines (`attachment`,
//   `queue-operation`, `last-prompt`, ...) that carry nothing for chat. An assistant message is
//   written one content block per line under the same `message.id`, each with the message's
//   `stop_reason`; tool results come back as `user` lines of `tool_result` blocks.
// - Pi 1.9: `<PI_CODING_AGENT_DIR or ~/.pi/agent>/sessions/--<cwd, "/" "\" ":" as "-">--/<time>_<id>.jsonl`
//   (`--session-id` again). Entries are `{ type: 'message', id, message }` with `role` `user`,
//   `assistant` (`text` / `thinking` / `toolCall` blocks and a `stopReason`) or `toolResult`. Pi
//   writes the file once the first reply arrives, with every entry before it.
// - Gemini CLI 0.73: `<GEMINI_CLI_HOME or ~>/.gemini/tmp/<project>/chats/session-<time>-<first 8 of
//   the id>.jsonl` (`--session-id` again), first line `{ sessionId, ... }`. Messages are
//   `{ id, type: 'user' | 'gemini' | 'info' | 'error', content }`; a `gemini` message is written
//   again under the same id as its `toolCalls` are scheduled and finish (`status` `success`,
//   `error`, `cancelled`); `{ $set }` lines carry metadata. Tool results also come back as `user`
//   messages of `functionResponse` parts, which carry nothing new.
// Codex and OpenCode TUIs are clients of the harness's own local server; chat follows those through
// the server (native-session.ts). Antigravity, Gemini and the other ACP harnesses keep their
// sessions in forms not read yet; for them chat reads the TUI's screen (tui-conversation in dev-view).
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * How chat follows a family's terminal sessions: an append-only log it reads (Claude Code, Pi), or
 * the harness's own local server its TUI is a client of (Codex, OpenCode; native-session.ts).
 */
export type NativeTranscriptFormat =
  | 'claude-code-jsonl'
  | 'pi-jsonl'
  | 'gemini-jsonl'
  | 'codex-app-server'
  | 'opencode-server'

/** The formats read from a log file here; the others are followed through a server. */
export type NativeLogFormat = 'claude-code-jsonl' | 'pi-jsonl' | 'gemini-jsonl'

const FAMILY_FORMATS: Readonly<Record<string, NativeTranscriptFormat>> = {
  'claude-code': 'claude-code-jsonl',
  pi: 'pi-jsonl',
  gemini: 'gemini-jsonl',
  codex: 'codex-app-server',
  opencode: 'opencode-server',
}

/** One thing a log line says, for the host to record. */
export type NativeTranscriptItem =
  /** The person's message (typed in the TUI, or sent from chat through the TUI). */
  | Readonly<{ kind: 'user'; id: string; text: string }>
  /** An ACP-shaped update the event producer reads (text, tool calls, the turn's end). */
  | Readonly<{ kind: 'update'; update: Readonly<Record<string, unknown>> }>
  /**
   * Reasoning the harness showed in its own TUI (Claude Code and Pi `thinking` blocks, Gemini
   * thoughts), whole as the log wrote it. `id` is unique within the log.
   */
  | Readonly<{ kind: 'reasoning'; id: string; text: string }>
  /**
   * The model and reasoning level the session runs on now, as the log says (Claude Code names both
   * on every reply; Pi writes a line when either changes). Only sent when one of them changed.
   */
  | Readonly<{ kind: 'settings'; modelId?: string; effort?: string }>

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** The log format of a family whose terminal sessions chat can follow, by its log. */
export function nativeTranscriptFormat(
  family: string | undefined
): NativeTranscriptFormat | undefined {
  return family === undefined ? undefined : FAMILY_FORMATS[family]
}

export function isNativeLogFormat(format: NativeTranscriptFormat): format is NativeLogFormat {
  return format === 'claude-code-jsonl' || format === 'pi-jsonl' || format === 'gemini-jsonl'
}

/** Claude Code's project folder name for a working directory. */
export function claudeProjectFolder(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

/** Pi's session folder name for a working directory. */
export function piSessionFolder(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/

/**
 * Where the log of conversation `id` is, or will be, for a harness started in `cwd`: the candidate
 * files in order. `cwds` lists the folder as given and as the OS resolves it (macOS `/tmp` is
 * `/private/tmp`), since the harness names its folder by the path it sees.
 */
export function nativeTranscriptLocator(
  format: NativeLogFormat,
  input: Readonly<{
    cwds: readonly string[]
    conversationId: string
    env: Readonly<Record<string, string | undefined>>
    home?: string
  }>
): () => string | undefined {
  if (!ID.test(input.conversationId)) return () => undefined
  const home = input.home ?? homedir()
  if (format === 'claude-code-jsonl') {
    const root = input.env['CLAUDE_CONFIG_DIR'] || join(home, '.claude')
    const files = [...new Set(input.cwds)].map((cwd) =>
      join(root, 'projects', claudeProjectFolder(cwd), `${input.conversationId}.jsonl`)
    )
    return () => files.find((file) => existsSync(file))
  }
  if (format === 'gemini-jsonl') {
    const tmp = join(input.env['GEMINI_CLI_HOME'] || home, '.gemini', 'tmp')
    const suffix = `-${input.conversationId.slice(0, 8)}.jsonl`
    const id = input.conversationId
    return () => {
      let projects: string[]
      try {
        projects = readdirSync(tmp)
      } catch {
        return undefined
      }
      for (const project of projects) {
        const chats = join(tmp, project, 'chats')
        let names: string[]
        try {
          names = readdirSync(chats)
        } catch {
          continue
        }
        for (const name of names) {
          if (!name.startsWith('session-') || !name.endsWith(suffix)) continue
          const file = join(chats, name)
          if (firstLineSessionId(file) === id) return file
        }
      }
      return undefined
    }
  }
  const folders = piSessionFolders({ ...input, home })
  const suffix = `_${input.conversationId}.jsonl`
  return () => {
    for (const folder of folders) {
      let names: string[]
      try {
        names = readdirSync(folder)
      } catch {
        continue
      }
      const name = names.find((entry) => entry.endsWith(suffix))
      if (name) return join(folder, name)
    }
    return undefined
  }
}

/** The folders Pi keeps a working directory's sessions in, for each name of the directory. */
export function piSessionFolders(
  input: Readonly<{
    cwds: readonly string[]
    env: Readonly<Record<string, string | undefined>>
    home?: string
  }>
): string[] {
  const root = input.env['PI_CODING_AGENT_DIR'] || join(input.home ?? homedir(), '.pi', 'agent')
  return [...new Set(input.cwds)].map((cwd) => join(root, 'sessions', piSessionFolder(cwd)))
}

/** The `sessionId` a Gemini CLI session file names on its first line. */
function firstLineSessionId(file: string): string | undefined {
  let descriptor: number | undefined
  try {
    descriptor = openSync(file, 'r')
    const head = Buffer.alloc(4_096)
    const read = readSync(descriptor, head, 0, head.length, 0)
    const line = head.subarray(0, read).toString('utf8').split('\n')[0] ?? ''
    const parsed: unknown = JSON.parse(line)
    return isRecord(parsed) && typeof parsed['sessionId'] === 'string'
      ? parsed['sessionId']
      : undefined
  } catch {
    return undefined
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

/** The text of a message's content: a string, or its `text` blocks joined. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is Json => isRecord(block) && block['type'] === 'text')
    .map((block) => (typeof block['text'] === 'string' ? block['text'] : ''))
    .filter((text) => text.length > 0)
    .join('\n\n')
}

/** Reasoning ids a log line may give, made safe for the event contract. */
function reasoningId(...parts: readonly (string | number)[]): string | undefined {
  const id = parts
    .join('.')
    .replace(/[^a-zA-Z0-9_.:-]/g, '-')
    .slice(0, 128)
  return /^[a-zA-Z0-9]/.test(id) ? id : undefined
}

type SettingsTracker = {
  (modelId?: string, effort?: string): NativeTranscriptItem[]
  /** What the session runs on as far as the log has said, as one item; none before it says. */
  current(): NativeTranscriptItem[]
}

/** Remembers the model and level last reported, so only a change is sent on. */
function settingsTracker(): SettingsTracker {
  let model: string | undefined
  let level: string | undefined
  const current = (): NativeTranscriptItem[] =>
    model === undefined && level === undefined
      ? []
      : [
          {
            kind: 'settings',
            ...(model !== undefined ? { modelId: model } : {}),
            ...(level !== undefined ? { effort: level } : {}),
          },
        ]
  const observe = (modelId?: string, effort?: string): NativeTranscriptItem[] => {
    const nextModel = modelId && modelId.length <= 256 ? modelId : model
    const nextLevel = effort && effort.length <= 32 ? effort : level
    if (nextModel === model && nextLevel === level) return []
    model = nextModel
    level = nextLevel
    return current()
  }
  return Object.assign(observe, { current })
}

/** A tool result's output as text (Claude: a string or text blocks). */
function toolOutput(content: unknown): string | undefined {
  const text = contentText(content)
  return text.length > 0 ? text : undefined
}

// Claude Code writes these into `user` lines for its own bookkeeping; none is the person's words.
const CLAUDE_COMMAND = /<command-name>\s*([^<]+?)\s*<\/command-name>/
const CLAUDE_COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/
const CLAUDE_INTERRUPTED = /^\[Request interrupted by user/
const CLAUDE_BOOKKEEPING =
  /^(<local-command-(stdout|stderr|caveat)>|<bash-(input|stdout|stderr)>|<system-reminder>|Caveat: )/

/** What the person typed, from a Claude `user` text; undefined for Claude's own bookkeeping. */
function claudeUserText(text: string): string | undefined {
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined
  const command = CLAUDE_COMMAND.exec(trimmed)
  if (command) {
    const args = CLAUDE_COMMAND_ARGS.exec(trimmed)?.[1]?.trim()
    return args ? `${command[1]} ${args}` : command[1]
  }
  if (CLAUDE_BOOKKEEPING.test(trimmed)) return undefined
  return trimmed
}

export type NativeTranscriptMapper = Readonly<{
  /** The items one log line stands for. A line that is not JSON, or says nothing, maps to none. */
  line(text: string): NativeTranscriptItem[]
  /**
   * Called when the log has gone quiet: a turn whose last message said it ended closes now. A
   * Claude message is written one block per line, so its end is only certain once nothing follows.
   */
  settle(): NativeTranscriptItem[]
  /**
   * Reads a line of the log's history that is not drawn (a resumed conversation's earlier turns,
   * or what was recorded before an app restart): only what the session runs on is kept from it.
   * Pi names its model once, when the session starts, so it is only ever found back there.
   */
  skip(text: string): void
  /** The model and level the log has named so far, as one item; none before it names either. */
  settings(): NativeTranscriptItem[]
}>

export function createNativeTranscriptMapper(format: NativeLogFormat): NativeTranscriptMapper {
  const settings = settingsTracker()
  const mapper =
    format === 'claude-code-jsonl'
      ? claudeMapper(settings)
      : format === 'gemini-jsonl'
        ? geminiMapper()
        : piMapper(settings)
  return {
    line: mapper.line,
    settle: mapper.settle,
    skip(text) {
      mapper.line(text)
      // A turn the history ended is not this view's to end again.
      mapper.forget()
    },
    settings: settings.current,
  }
}

/** The id of the person's message a log line records, when it records one. */
export function nativeTranscriptUserId(format: NativeLogFormat, text: string): string | undefined {
  const item = createNativeTranscriptMapper(format)
    .line(text)
    .find((entry) => entry.kind === 'user')
  return item?.kind === 'user' ? item.id : undefined
}

type FormatMapper = Readonly<{
  line(text: string): NativeTranscriptItem[]
  settle(): NativeTranscriptItem[]
  /** Drops a turn end held for the log to go quiet. */
  forget(): void
}>

/** How long a Gemini reply with no tool call stays unsettled: the CLI may yet add its tool calls. */
const GEMINI_SETTLE_MS = 1_500

function geminiMapper(now: () => number = Date.now): FormatMapper {
  const said = new Map<string, string>()
  const users = new Set<string>()
  const started = new Set<string>()
  const ended = new Set<string>()
  const thoughtsSeen = new Set<string>()
  let pendingEnd: { id: string; at: number } | undefined

  const settle = (force: boolean): NativeTranscriptItem[] => {
    if (!pendingEnd || (!force && now() - pendingEnd.at < GEMINI_SETTLE_MS)) return []
    pendingEnd = undefined
    return [
      { kind: 'update', update: { sessionUpdate: 'prompt_response', stopReason: 'end_turn' } },
    ]
  }

  // Gemini parts are `{ text }` with no `type`.
  const partsText = (content: unknown): string =>
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((part) =>
              isRecord(part) && typeof part['text'] === 'string' && part['thought'] !== true
                ? [part['text']]
                : []
            )
            .join('')
        : ''

  const toolOutputOf = (call: Json): unknown => {
    const result = Array.isArray(call['result']) ? call['result'] : []
    for (const part of result) {
      if (!isRecord(part) || !isRecord(part['functionResponse'])) continue
      const response = part['functionResponse']['response']
      if (isRecord(response)) return response['output'] ?? response['error'] ?? response
      return response
    }
    return undefined
  }

  return {
    settle: () => settle(false),
    forget: () => {
      pendingEnd = undefined
    },
    line(line) {
      let entry: unknown
      try {
        entry = JSON.parse(line)
      } catch {
        return []
      }
      if (!isRecord(entry) || typeof entry['id'] !== 'string' || !ID.test(entry['id'])) return []
      const id = entry['id']
      const type = entry['type']
      if (type === 'user') {
        const content = entry['content']
        // Tool results come back as the user's turn; the tool call already carries them.
        if (
          Array.isArray(content) &&
          content.some((part) => isRecord(part) && part['functionResponse'] !== undefined)
        )
          return []
        const text = partsText(content).trim()
        if (!text || text.startsWith('<session_context>') || users.has(id)) return []
        users.add(id)
        return [...settle(true), { kind: 'user', id, text }]
      }
      if (type === 'error' || type === 'info') {
        const text = partsText(entry['content']).trim()
        if (type === 'info' && !/cancel/i.test(text)) return []
        if (users.has(id)) return []
        users.add(id)
        pendingEnd = undefined
        return [
          {
            kind: 'update',
            update:
              type === 'error'
                ? { sessionUpdate: 'prompt_response', stopReason: 'error', errorMessage: text }
                : { sessionUpdate: 'prompt_response', stopReason: 'cancelled' },
          },
        ]
      }
      if (type !== 'gemini') return []
      // Another write of a reply still in the turn: whatever ended it is not the end yet.
      pendingEnd = undefined
      const items: NativeTranscriptItem[] = []
      const whole = partsText(entry['content'])
      const before = said.get(id) ?? ''
      if (whole && whole !== before) {
        said.set(id, whole)
        const rest = !before ? whole : whole.startsWith(before) ? whole.slice(before.length) : ''
        if (rest)
          items.push({
            kind: 'update',
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: id,
              content: { type: 'text', text: rest },
            },
          })
      }
      // Thoughts are written whole as the reply grows; each is shown once.
      const thoughtList = Array.isArray(entry['thoughts']) ? entry['thoughts'] : []
      for (const [index, thought] of thoughtList.entries()) {
        if (!isRecord(thought)) continue
        const subject = typeof thought['subject'] === 'string' ? thought['subject'].trim() : ''
        const description =
          typeof thought['description'] === 'string' ? thought['description'].trim() : ''
        const text =
          subject && description ? `**${subject}**\n\n${description}` : subject || description
        const thoughtId = reasoningId(id, index)
        if (!text || !thoughtId || thoughtsSeen.has(thoughtId)) continue
        thoughtsSeen.add(thoughtId)
        items.push({ kind: 'reasoning', id: thoughtId, text })
      }
      const calls = Array.isArray(entry['toolCalls']) ? entry['toolCalls'] : []
      let callOpen = false
      for (const call of calls) {
        if (!isRecord(call) || typeof call['id'] !== 'string' || !ID.test(call['id'])) continue
        const callId = call['id']
        if (!started.has(callId)) {
          started.add(callId)
          const title =
            typeof call['displayName'] === 'string'
              ? call['displayName']
              : typeof call['name'] === 'string'
                ? call['name']
                : undefined
          items.push({
            kind: 'update',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: callId,
              ...(title ? { title } : {}),
              status: 'in_progress',
              ...(call['args'] !== undefined ? { rawInput: call['args'] } : {}),
            },
          })
        }
        const status = call['status']
        if (status === 'success' || status === 'error' || status === 'cancelled') {
          if (ended.has(callId)) continue
          ended.add(callId)
          const output = toolOutputOf(call)
          items.push({
            kind: 'update',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: callId,
              status: status === 'success' ? 'completed' : 'failed',
              ...(output !== undefined ? { rawOutput: output } : {}),
            },
          })
        } else callOpen = true
      }
      // A reply that called no tool ends the turn, once the CLI has written all it will.
      if (calls.length === 0 && whole) pendingEnd = { id, at: now() }
      else if (callOpen) pendingEnd = undefined
      return items
    },
  }
}

function claudeMapper(settings: SettingsTracker): FormatMapper {
  // The end of the turn the newest assistant message announced, held until another line or quiet.
  let pendingEnd: string | undefined
  // Thinking blocks already seen per message, for their ids.
  const thoughts = new Map<string, number>()
  // Text blocks already seen per message, so a second block is set apart from the first.
  const textBlocks = new Map<string, number>()
  const settle = (): NativeTranscriptItem[] => {
    if (pendingEnd === undefined) return []
    const stopReason = pendingEnd
    pendingEnd = undefined
    return [{ kind: 'update', update: { sessionUpdate: 'prompt_response', stopReason } }]
  }
  return {
    settle,
    forget: () => {
      pendingEnd = undefined
    },
    line(text) {
      let entry: unknown
      try {
        entry = JSON.parse(text)
      } catch {
        return []
      }
      if (!isRecord(entry) || entry['isSidechain'] === true) return []
      const type = entry['type']
      if (type !== 'user' && type !== 'assistant') return []
      const message = entry['message']
      if (!isRecord(message)) return []
      if (type === 'assistant') {
        const messageId = typeof message['id'] === 'string' ? message['id'] : undefined
        const items: NativeTranscriptItem[] = []
        // Every reply names the model and level it ran on; `<synthetic>` is Claude's own notice.
        const model = message['model']
        items.push(
          ...settings(
            typeof model === 'string' && !model.startsWith('<') ? model : undefined,
            typeof entry['effort'] === 'string' ? entry['effort'] : undefined
          )
        )
        // A block of a new message ends the turn the earlier one closed (never the case in a
        // well-formed log, but a turn is never left open on a line that disagrees).
        if (pendingEnd !== undefined && messageId !== undefined && !textBlocks.has(messageId))
          items.push(...settle())
        const content = Array.isArray(message['content']) ? message['content'] : []
        for (const block of content) {
          if (!isRecord(block)) continue
          if (block['type'] === 'thinking' && typeof block['thinking'] === 'string') {
            // A model that keeps its reasoning private writes the block with no text.
            const thought = block['thinking'].trim()
            const seen = messageId ? (thoughts.get(messageId) ?? 0) : 0
            if (messageId) thoughts.set(messageId, seen + 1)
            const id = messageId ? reasoningId(messageId, seen) : undefined
            if (thought && id) items.push({ kind: 'reasoning', id, text: thought })
          } else if (
            block['type'] === 'text' &&
            typeof block['text'] === 'string' &&
            block['text']
          ) {
            const seen = messageId ? (textBlocks.get(messageId) ?? 0) : 0
            if (messageId) textBlocks.set(messageId, seen + 1)
            items.push({
              kind: 'update',
              update: {
                sessionUpdate: 'agent_message_chunk',
                ...(messageId ? { messageId } : {}),
                content: { type: 'text', text: seen > 0 ? `\n\n${block['text']}` : block['text'] },
              },
            })
          } else if (block['type'] === 'tool_use' && typeof block['id'] === 'string') {
            if (messageId && !textBlocks.has(messageId)) textBlocks.set(messageId, 0)
            items.push({
              kind: 'update',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: block['id'],
                ...(typeof block['name'] === 'string' ? { title: block['name'] } : {}),
                status: 'in_progress',
                ...(block['input'] !== undefined ? { rawInput: block['input'] } : {}),
              },
            })
          }
        }
        const stop = message['stop_reason']
        if (stop === 'end_turn' || stop === 'stop_sequence' || stop === 'max_tokens')
          pendingEnd = 'end_turn'
        else if (stop === 'refusal') pendingEnd = 'refusal'
        return items
      }
      // A `user` line: the person's words, Claude's bookkeeping, or tool results.
      if (entry['isMeta'] === true) return []
      const items: NativeTranscriptItem[] = [...settle()]
      const content = message['content']
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isRecord(block) || block['type'] !== 'tool_result') continue
          if (typeof block['tool_use_id'] !== 'string') continue
          const output = toolOutput(block['content'])
          items.push({
            kind: 'update',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: block['tool_use_id'],
              status: block['is_error'] === true ? 'failed' : 'completed',
              ...(output !== undefined ? { rawOutput: output } : {}),
            },
          })
        }
      }
      const said = contentText(content).trim()
      if (CLAUDE_INTERRUPTED.test(said)) {
        items.push({
          kind: 'update',
          update: { sessionUpdate: 'prompt_response', stopReason: 'cancelled' },
        })
        return items
      }
      const typed = claudeUserText(said)
      const id = typeof entry['uuid'] === 'string' ? entry['uuid'] : undefined
      if (typed !== undefined && id !== undefined) items.push({ kind: 'user', id, text: typed })
      return items
    },
  }
}

function piMapper(settings: SettingsTracker): FormatMapper {
  return {
    settle: () => [],
    forget: () => undefined,
    line(text) {
      let entry: unknown
      try {
        entry = JSON.parse(text)
      } catch {
        return []
      }
      if (!isRecord(entry)) return []
      // Pi writes the session's model and thinking level when it starts and whenever they change.
      if (entry['type'] === 'model_change')
        return typeof entry['provider'] === 'string' && typeof entry['modelId'] === 'string'
          ? settings(`${entry['provider']}/${entry['modelId']}`)
          : []
      if (entry['type'] === 'thinking_level_change')
        return typeof entry['thinkingLevel'] === 'string'
          ? settings(undefined, entry['thinkingLevel'])
          : []
      if (entry['type'] !== 'message' || !isRecord(entry['message'])) return []
      const id = typeof entry['id'] === 'string' ? entry['id'] : undefined
      const message = entry['message']
      const role = message['role']
      if (role === 'user') {
        const said = contentText(message['content']).trim()
        return said && id ? [{ kind: 'user', id, text: said }] : []
      }
      if (role === 'toolResult') {
        if (typeof message['toolCallId'] !== 'string') return []
        const output = toolOutput(message['content'])
        return [
          {
            kind: 'update',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: message['toolCallId'],
              status: message['isError'] === true ? 'failed' : 'completed',
              ...(output !== undefined ? { rawOutput: output } : {}),
              ...(typeof message['durationMs'] === 'number'
                ? { durationMs: message['durationMs'] }
                : {}),
            },
          },
        ]
      }
      if (role !== 'assistant') return []
      const items: NativeTranscriptItem[] = []
      if (typeof message['provider'] === 'string' && typeof message['model'] === 'string')
        items.push(...settings(`${message['provider']}/${message['model']}`))
      const content = Array.isArray(message['content']) ? message['content'] : []
      let texts = 0
      let thoughts = 0
      for (const [index, block] of content.entries()) {
        if (!isRecord(block)) continue
        if (block['type'] === 'thinking' && typeof block['thinking'] === 'string') {
          const said = block['thinking'].trim()
          const reasoning = id ? reasoningId(id, thoughts) : reasoningId('pi', index)
          thoughts += 1
          if (said && reasoning) items.push({ kind: 'reasoning', id: reasoning, text: said })
        } else if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text']) {
          items.push({
            kind: 'update',
            update: {
              sessionUpdate: 'agent_message_chunk',
              ...(id ? { messageId: id } : {}),
              content: { type: 'text', text: texts > 0 ? `\n\n${block['text']}` : block['text'] },
            },
          })
          texts += 1
        } else if (block['type'] === 'toolCall' && typeof block['id'] === 'string') {
          items.push({
            kind: 'update',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: block['id'],
              ...(typeof block['name'] === 'string' ? { title: block['name'] } : {}),
              status: 'in_progress',
              ...(block['arguments'] !== undefined ? { rawInput: block['arguments'] } : {}),
            },
          })
        }
      }
      const stop = message['stopReason']
      if (stop === 'stop' || stop === 'length')
        items.push({
          kind: 'update',
          update: { sessionUpdate: 'prompt_response', stopReason: 'end_turn' },
        })
      else if (stop === 'aborted')
        items.push({
          kind: 'update',
          update: { sessionUpdate: 'prompt_response', stopReason: 'cancelled' },
        })
      else if (stop === 'error')
        items.push({
          kind: 'update',
          update: {
            sessionUpdate: 'prompt_response',
            stopReason: 'error',
            ...(typeof message['errorMessage'] === 'string'
              ? { errorMessage: message['errorMessage'] }
              : {}),
          },
        })
      return items
    },
  }
}

/** How often the log is looked for and read. */
const NATIVE_TRANSCRIPT_POLL_MS = 250
/** The most read from the log in one pass. */
const READ_MAX_BYTES = 4 * 1024 * 1024
/** A line longer than this (a pasted image, a huge tool output) is skipped, not held. */
const LINE_MAX_BYTES = 8 * 1024 * 1024

export type NativeTranscriptTail = Readonly<{
  /** Stops following; the log is read one last time first. */
  stop(): Promise<void>
}>

/** How long the log must stay quiet before the harness is looked for in another file. */
const ROTATION_QUIET_MS = 1_000

/**
 * Every complete line of `file` before `end`, with the byte offset it starts at, read in bounded
 * chunks. A line longer than LINE_MAX_BYTES is passed over.
 */
async function eachLine(
  file: string,
  end: number,
  visit: (text: string, start: number) => void
): Promise<void> {
  const handle = await open(file, 'r')
  const decoder = new TextDecoder()
  try {
    let position = 0
    let lineStart = 0
    let held: Buffer[] = []
    let heldBytes = 0
    let skipping = false
    while (position < end) {
      const length = Math.min(end - position, READ_MAX_BYTES)
      const chunk = Buffer.alloc(length)
      const { bytesRead } = await handle.read(chunk, 0, length, position)
      if (bytesRead === 0) break
      let from = 0
      let newline: number
      while ((newline = chunk.indexOf(0x0a, from)) >= 0 && newline < bytesRead) {
        const part = chunk.subarray(from, newline)
        if (!skipping) {
          const text = decoder.decode(heldBytes > 0 ? Buffer.concat([...held, part]) : part).trim()
          if (text) visit(text, lineStart)
        }
        skipping = false
        held = []
        heldBytes = 0
        from = newline + 1
        lineStart = position + from
      }
      if (from < bytesRead && !skipping) {
        held.push(Buffer.from(chunk.subarray(from, bytesRead)))
        heldBytes += bytesRead - from
        if (heldBytes > LINE_MAX_BYTES) {
          skipping = true
          held = []
          heldBytes = 0
        }
      }
      position += bytesRead
    }
  } finally {
    await handle.close()
  }
}

/**
 * Follows the log `locate` finds: once it exists, every complete line from where it starts is
 * handed to `onLine`, and `onQuiet` runs after a pass that read nothing. Where it starts: its end
 * when found (`fromEnd`, a resumed conversation), else the last line `recorded` says was already
 * recorded (the app restarted while the harness ran on: what it wrote since is caught up, and what
 * was recorded before, much of which the event log may have let go, is not recorded again), else
 * its start. Lines before the start go to `onSkipped`, then `onStarted` runs.
 * `onFound` runs once per file, when it is first found. With `successor`, a log that went quiet is
 * left for the file the harness now writes (Pi starts a new file on /new, /fork, /clone and
 * /resume), which is followed the same way. Polls; a log that never appears is never read.
 */
/**
 * The most of a resumed log replayed as its history: the newest turns of a long conversation,
 * well past what the event log keeps of one session.
 */
const HISTORY_REPLAY_MAX_BYTES = 4 * 1024 * 1024

export function tailNativeTranscript(input: {
  locate: () => string | undefined
  /** Skip what the log already holds when it is found (a resumed conversation). */
  fromEnd?: boolean
  /**
   * With `fromEnd`: what the log already holds is handed to `onHistory` first (at most its last
   * `HISTORY_REPLAY_MAX_BYTES`), so a resumed conversation's chat shows the turns before it. Read
   * live afterwards from the end, as `fromEnd` alone.
   */
  onHistory?: (line: string) => void
  /** Whether a line's content is already recorded: reading starts at the last such line. */
  recorded?: (line: string) => boolean
  onSkipped?: (line: string) => void
  onStarted?: () => void
  onFound?: (file: string) => void
  /**
   * The file the harness writes now instead of `current`, when there is one: asked once `current`
   * has been quiet a while (`modifiedMs` is when it last changed).
   */
  successor?: (current: string, modifiedMs: number) => string | undefined
  onLine: (line: string) => void
  onQuiet?: () => void
  pollMs?: number
  /** How long the log must be quiet before `successor` is asked. */
  rotationQuietMs?: number
}): NativeTranscriptTail {
  let file: string | undefined
  let offset = 0
  let remainder = Buffer.alloc(0)
  let skipping = false
  let stopped = false
  let running: Promise<void> | undefined
  let quietSince: number | undefined
  const decoder = new TextDecoder()

  /** Where to start reading `found`; lines before it are handed over as skipped. */
  const begin = async (found: string, fromEnd: boolean): Promise<void> => {
    let size = 0
    try {
      size = statSync(found).size
    } catch {
      size = 0
    }
    let start = fromEnd ? size : 0
    if (fromEnd && input.onHistory && size > 0) {
      const onHistory = input.onHistory
      const from = Math.max(0, size - HISTORY_REPLAY_MAX_BYTES)
      await eachLine(found, size, (text, at) => {
        if (at >= from) onHistory(text)
      })
    }
    if (!fromEnd && input.recorded && size > 0) {
      const recorded = input.recorded
      await eachLine(found, size, (text, at) => {
        if (recorded(text)) start = at
      })
    }
    if (start > 0 && input.onSkipped) {
      const onSkipped = input.onSkipped
      await eachLine(found, start, (text) => onSkipped(text))
    }
    file = found
    offset = start
    remainder = Buffer.alloc(0)
    skipping = false
    quietSince = undefined
    input.onFound?.(found)
    input.onStarted?.()
  }

  const pass = async (): Promise<void> => {
    if (!file) {
      const found = input.locate()
      if (!found) return
      await begin(found, input.fromEnd === true)
    }
    const current = file as string
    let size: number
    let modifiedMs: number
    try {
      const stat = statSync(current)
      size = stat.size
      modifiedMs = stat.mtimeMs
    } catch {
      return
    }
    // The harness rewrote its log (Pi migrating an old session): read it again from the start.
    if (size < offset) {
      offset = 0
      remainder = Buffer.alloc(0)
    }
    if (size === offset) {
      input.onQuiet?.()
      const now = Date.now()
      quietSince ??= now
      if (input.successor && now - quietSince >= (input.rotationQuietMs ?? ROTATION_QUIET_MS)) {
        quietSince = now
        const next = input.successor(current, modifiedMs)
        // A new file is read from its start, or from where an earlier run of this view got to.
        if (next && next !== current) await begin(next, false)
      }
      return
    }
    quietSince = undefined
    const length = Math.min(size - offset, READ_MAX_BYTES)
    const handle = await open(current, 'r')
    let chunk: Buffer
    try {
      chunk = Buffer.alloc(length)
      const { bytesRead } = await handle.read(chunk, 0, length, offset)
      chunk = chunk.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
    offset += chunk.length
    let buffer = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk
    let newline: number
    while ((newline = buffer.indexOf(0x0a)) >= 0) {
      const line = buffer.subarray(0, newline)
      buffer = buffer.subarray(newline + 1)
      if (skipping) {
        skipping = false
        continue
      }
      const text = decoder.decode(line).trim()
      if (!text) continue
      try {
        input.onLine(text)
      } catch {
        // One line the event log refuses never costs the lines after it.
      }
    }
    if (buffer.length > LINE_MAX_BYTES) {
      skipping = true
      buffer = Buffer.alloc(0)
    }
    remainder = Buffer.from(buffer)
  }

  const tick = () => {
    if (stopped || running) return
    running = pass()
      .catch(() => undefined)
      .finally(() => {
        running = undefined
      })
  }
  const timer = setInterval(tick, input.pollMs ?? NATIVE_TRANSCRIPT_POLL_MS)
  tick()
  return {
    async stop() {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      await running
      await pass().catch(() => undefined)
      input.onQuiet?.()
    },
  }
}

/**
 * The Pi session file the harness writes now instead of `current`: Pi leaves its file for a new
 * one on /new, /fork and /clone, and for another session's on /resume, in the folder it keeps for
 * the working directory. The file changed last after `current` did, and after `since` (the run
 * started), wins. A file another run of this host holds (`taken`, by Pi session id) is never one.
 */
export function piSessionSuccessor(
  input: Readonly<{
    folders: readonly string[]
    since: number
    taken: (sessionId: string) => boolean
  }>
): (current: string, modifiedMs: number) => string | undefined {
  return (current, modifiedMs) => {
    let best: { file: string; modifiedMs: number } | undefined
    for (const folder of new Set(input.folders)) {
      let names: string[]
      try {
        names = readdirSync(folder)
      } catch {
        continue
      }
      for (const name of names) {
        const id = piSessionFileId(name)
        if (id === undefined || input.taken(id)) continue
        const file = join(folder, name)
        if (file === current) continue
        let changed: number
        try {
          changed = statSync(file).mtimeMs
        } catch {
          continue
        }
        if (changed <= modifiedMs || changed < input.since) continue
        if (!best || changed > best.modifiedMs) best = { file, modifiedMs: changed }
      }
    }
    return best?.file
  }
}

/** The session id a Pi session file is named for (`<time>_<id>.jsonl`). */
export function piSessionFileId(name: string): string | undefined {
  const base = name.slice(name.lastIndexOf('/') + 1)
  if (!base.endsWith('.jsonl')) return undefined
  const id = base.slice(base.indexOf('_') + 1, -'.jsonl'.length)
  return base.includes('_') && ID.test(id) ? id : undefined
}
