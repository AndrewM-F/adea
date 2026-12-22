// The conversation an Antigravity CLI (`agy`) terminal holds (adea#450). Its CLI takes no id for a
// new conversation, so the host learns the id from agy itself: `statusLine`, a documented setting,
// runs a command on every state change and pipes it a JSON report naming the conversation and the
// folder agy was started in. Each launch gets its own report file, passed through `--settings`,
// which holds for that one process and is never saved. So the id is the one THIS pane's agy names,
// never the folder's latest (`--continue`), which could be another session's chat.
//
// The report also names the person's account, so only the id and the folder are written down. The
// person's own status line keeps running and drawing; settings that cannot be read are left alone,
// and that launch records no conversation.
import { readFileSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { shellWord } from '../terminal/harness-in-shell'
import { sessionLaunchFilePath, writeSessionLaunchFile } from './launch-files'

/** agy names a conversation by a UUID; anything else is not one. */
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const REPORT_MAX_BYTES = 16 * 1024
const POLL_MS = 1000

function isAntigravityConversationId(value: string): boolean {
  return CONVERSATION_ID.test(value)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The status line command: writes the report's `conversation_id` and `cwd` pairs to `report`
 * (0600, replaced whole), then hands the report on to the person's own command, if any.
 */
function antigravityStatusCommand(report: string, own?: string): string {
  const file = shellWord(report)
  const part = shellWord(`${report}.new`)
  const pairs = shellWord('"(conversation_id|cwd)"[[:space:]]*:[[:space:]]*"([^"\\]|\\\\.)*"')
  return [
    'p=$(cat)',
    `(umask 077; printf '%s\\n' "$p" | grep -oE ${pairs} > ${part} && mv -f ${part} ${file}) 2>/dev/null`,
    own === undefined ? 'exit 0' : `printf '%s\\n' "$p" | sh -c ${shellWord(own)}`,
  ].join('; ')
}

/** The person's own agy settings; undefined when they exist but cannot be read as an object. */
function ownSettings(home: string): Record<string, unknown> | undefined {
  let text: string
  try {
    text = readFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')
  } catch (error) {
    return (error as { code?: unknown }).code === 'ENOENT' ? {} : undefined
  }
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** The `statusLine` this launch runs with; undefined when the person's own cannot be kept. */
function reportingStatusLine(own: unknown, report: string): Record<string, unknown> | undefined {
  const quiet = {
    type: 'command',
    command: antigravityStatusCommand(report),
    enabled: true,
    // Prints nothing: agy's own status line stays as it is.
    stack_with_default: true,
  }
  if (own === undefined || own === null) return quiet
  if (!isRecord(own)) return undefined
  if (own['enabled'] === false || own['command'] === undefined || own['command'] === '')
    return quiet
  // agy reads a missing `type` as "command", its only one.
  if ((own['type'] ?? 'command') !== 'command' || typeof own['command'] !== 'string')
    return undefined
  return { ...own, command: antigravityStatusCommand(report, own['command']) }
}

/**
 * Makes an agy terminal launch report its conversation: `args` with the launch's own settings file
 * in place of the inline `--settings`, and the report file to follow. Undefined, and nothing
 * written, where it cannot be done without overriding something the person set.
 */
export function prepareAntigravityReport(input: {
  dataDir: string
  runtimeSessionId: string
  args: readonly string[]
  env?: Readonly<Record<string, string | undefined>>
  platform?: NodeJS.Platform
}): Readonly<{ args: string[]; report: string }> | undefined {
  // agy hands the command to `sh`.
  if ((input.platform ?? process.platform) === 'win32') return undefined
  const args = [...input.args]
  const flags = args.flatMap((arg, index) => (/^--?settings(?:=|$)/.test(arg) ? [index] : []))
  let settings: Record<string, unknown> = {}
  if (flags.length > 0) {
    // The host's own inline switch is merged; settings the person passes are theirs.
    const at = flags[0]!
    const inline = args[at + 1]
    if (flags.length > 1 || args[at] !== '--settings' || !inline?.startsWith('{')) return undefined
    try {
      const value: unknown = JSON.parse(inline)
      if (!isRecord(value) || Object.hasOwn(value, 'statusLine')) return undefined
      settings = value
    } catch {
      return undefined
    }
    args.splice(at, 2)
  }
  const own = ownSettings(input.env?.['HOME'] || homedir())
  const report = sessionLaunchFilePath(input.dataDir, input.runtimeSessionId, '.agy-conversation')
  if (!own || !report) return undefined
  const statusLine = reportingStatusLine(own['statusLine'], report)
  if (!statusLine) return undefined
  try {
    const file = writeSessionLaunchFile(
      input.dataDir,
      input.runtimeSessionId,
      '.agy-settings.json',
      JSON.stringify({ ...settings, statusLine })
    )
    return file ? { args: ['--settings', file, ...args], report } : undefined
  } catch {
    return undefined
  }
}

/**
 * The conversation a report names: exactly one id, a UUID, from an agy started in one of `cwds`.
 * Undefined for anything else, an empty id (nothing asked yet) included.
 */
export function antigravityReportedConversation(
  text: string,
  cwds: readonly string[]
): string | undefined {
  const found: Record<'conversation_id' | 'cwd', Set<string>> = {
    conversation_id: new Set(),
    cwd: new Set(),
  }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let pair: unknown
    try {
      pair = JSON.parse(`{${line}}`)
    } catch {
      return undefined
    }
    if (!isRecord(pair)) return undefined
    for (const key of ['conversation_id', 'cwd'] as const)
      if (typeof pair[key] === 'string') found[key].add(pair[key])
  }
  const [id] = found.conversation_id
  const [cwd] = found.cwd
  if (found.conversation_id.size !== 1 || found.cwd.size !== 1) return undefined
  if (id === undefined || cwd === undefined || !cwds.includes(cwd)) return undefined
  return isAntigravityConversationId(id) ? id : undefined
}

/**
 * Follows a launch's report file and says each conversation the pane moves to (a first prompt,
 * agy's own /resume or /fork). `stop` reads it a last time, then removes it.
 */
export function followAntigravityConversation(input: {
  report: string
  cwds: readonly string[]
  onConversation: (id: string) => void
  pollMs?: number
}): Readonly<{ stop(): Promise<void> }> {
  let last: string | undefined
  let stopped = false
  const read = () => {
    let text: string
    try {
      if (statSync(input.report).size > REPORT_MAX_BYTES) return
      text = readFileSync(input.report, 'utf8')
    } catch {
      return // nothing reported yet
    }
    const id = antigravityReportedConversation(text, input.cwds)
    if (id === undefined || id === last) return
    last = id
    input.onConversation(id)
  }
  const timer = setInterval(read, input.pollMs ?? POLL_MS)
  timer.unref?.()
  read()
  return {
    async stop() {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      read()
      rmSync(input.report, { force: true })
    },
  }
}
