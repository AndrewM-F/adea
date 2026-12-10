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
// Codex, OpenCode, Antigravity and the other ACP harnesses keep their sessions in forms not read
// here yet; for them chat reads the TUI's screen (tui-conversation in dev-view).
import { existsSync, readdirSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type NativeTranscriptFormat = 'claude-code-jsonl' | 'pi-jsonl'

/** One thing a log line says, for the host to record. */
export type NativeTranscriptItem =
  /** The person's message (typed in the TUI, or sent from chat through the TUI). */
  | Readonly<{ kind: 'user'; id: string; text: string }>
  /** An ACP-shaped update the event producer reads (text, tool calls, the turn's end). */
  | Readonly<{ kind: 'update'; update: Readonly<Record<string, unknown>> }>

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** The log format of a family whose terminal sessions chat can follow, by its log. */
export function nativeTranscriptFormat(
  family: string | undefined
): NativeTranscriptFormat | undefined {
  return family === 'claude-code' ? 'claude-code-jsonl' : family === 'pi' ? 'pi-jsonl' : undefined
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
  format: NativeTranscriptFormat,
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
  const root = input.env['PI_CODING_AGENT_DIR'] || join(home, '.pi', 'agent')
  const folders = [...new Set(input.cwds)].map((cwd) =>
    join(root, 'sessions', piSessionFolder(cwd))
  )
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
}>

export function createNativeTranscriptMapper(
  format: NativeTranscriptFormat
): NativeTranscriptMapper {
  return format === 'claude-code-jsonl' ? claudeMapper() : piMapper()
}

function claudeMapper(): NativeTranscriptMapper {
  // The end of the turn the newest assistant message announced, held until another line or quiet.
  let pendingEnd: string | undefined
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
        // A block of a new message ends the turn the earlier one closed (never the case in a
        // well-formed log, but a turn is never left open on a line that disagrees).
        if (pendingEnd !== undefined && messageId !== undefined && !textBlocks.has(messageId))
          items.push(...settle())
        const content = Array.isArray(message['content']) ? message['content'] : []
        for (const block of content) {
          if (!isRecord(block)) continue
          if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text']) {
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

function piMapper(): NativeTranscriptMapper {
  return {
    settle: () => [],
    line(text) {
      let entry: unknown
      try {
        entry = JSON.parse(text)
      } catch {
        return []
      }
      if (!isRecord(entry) || entry['type'] !== 'message' || !isRecord(entry['message'])) return []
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
      const content = Array.isArray(message['content']) ? message['content'] : []
      let texts = 0
      for (const block of content) {
        if (!isRecord(block)) continue
        if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text']) {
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

/**
 * Follows the log `locate` finds: once it exists, every complete line from `fromEnd ? its size
 * when found : 0` on is handed to `onLine`, and `onQuiet` runs after a pass that read nothing.
 * `onFound` runs once, when the log is first found. Polls; a log that never appears is never read.
 */
export function tailNativeTranscript(input: {
  locate: () => string | undefined
  /** Skip what the log already holds when it is found (a resumed conversation). */
  fromEnd?: boolean
  onFound?: (file: string) => void
  onLine: (line: string) => void
  onQuiet?: () => void
  pollMs?: number
}): NativeTranscriptTail {
  let file: string | undefined
  let offset = 0
  let remainder = Buffer.alloc(0)
  let skipping = false
  let stopped = false
  let running: Promise<void> | undefined
  const decoder = new TextDecoder()

  const pass = async (): Promise<void> => {
    if (!file) {
      file = input.locate()
      if (!file) return
      if (input.fromEnd) {
        try {
          offset = statSync(file).size
        } catch {
          offset = 0
        }
      }
      input.onFound?.(file)
    }
    let size: number
    try {
      size = statSync(file).size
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
      return
    }
    const length = Math.min(size - offset, READ_MAX_BYTES)
    const handle = await open(file, 'r')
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
      if (text) input.onLine(text)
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
