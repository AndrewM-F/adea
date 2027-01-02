// One terminal of a remote Dev session, followed live from the web or the phone (adea#407). Output
// is long-polled from the machine by sequence and typed bytes go back in order, both through the
// same sealed relay request as every other Dev read. The terminal belongs to the machine: this
// never starts, restarts or reroutes it. Coming back after a lost connection reads on from the last
// byte shown, and a resize only tells the program its new size.
import {
  PEER_TERMINAL_MAX_WAIT_MS,
  PEER_TERMINAL_MAX_WRITE_BYTES,
  parsePeerTerminalChunk,
  type PeerDevRequest,
} from '@adea-ai/types/peer-dev'

import { createPeerOutputFilter } from './peer-terminal-filter'

/** `live`: following. `reconnecting`: reading again. `lost`: stopped until the person retries. */
export type RemoteTerminalState = 'connecting' | 'live' | 'reconnecting' | 'lost' | 'ended'

export type RemoteTerminalTarget = Readonly<{ id: string; generation: number }>

type Send = (request: PeerDevRequest) => Promise<unknown>

/** Reads in a row that may fail before the person is asked to retry. */
const MAX_FAILURES = 6
const MAX_BACKOFF_MS = 8_000

const codeOf = (error: unknown) =>
  error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
const messageOf = (error: unknown) =>
  error instanceof Error && error.message ? error.message : 'The machine did not answer.'

/** Refusals another read would only repeat: the terminal or this browser's access is gone. */
const FINAL = new Set([
  'permission_denied',
  'unauthorized',
  'not_found',
  'stale_generation',
  'capability_denied',
  'path_denied',
])

const fromBase64 = (data: string) => {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}
const toBase64 = (bytes: Uint8Array) => {
  if (bytes.length <= 4096) return btoa(String.fromCharCode(...bytes))
  let binary = ''
  for (let index = 0; index < bytes.length; index += 4096)
    binary += String.fromCharCode(...bytes.subarray(index, index + 4096))
  return btoa(binary)
}

const textEncoder = new TextEncoder()

/** Text as terminal input chunks the machine takes in one write each, never cutting a character. */
export function terminalInputChunks(text: string): Uint8Array[] {
  const bytes = textEncoder.encode(text)
  if (bytes.length <= PEER_TERMINAL_MAX_WRITE_BYTES) return bytes.length === 0 ? [] : [bytes]
  const chunks: Uint8Array[] = []
  let start = 0
  while (start < bytes.length) {
    let end = Math.min(bytes.length, start + PEER_TERMINAL_MAX_WRITE_BYTES)
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1
    chunks.push(bytes.slice(start, end))
    start = end
  }
  return chunks
}

export type RemoteTerminal = Readonly<{
  /** Types text. Writes go one at a time, in order; one that is not confirmed is never resent. */
  write(text: string): void
  /** Tells the terminal its new size; only the last size asked for is sent. */
  resize(cols: number, rows: number): void
  /** Reads on from the last byte shown, after `lost`. */
  retry(): void
  /** Stops reading while the page is hidden, and reads on from the same byte after. */
  pause(paused: boolean): void
  close(): void
}>

export function openRemoteTerminal(input: {
  send: Send
  terminal: RemoteTerminalTarget
  onOutput: (bytes: Uint8Array) => void
  onState: (state: RemoteTerminalState, why?: string) => void
  onWriteFailed: (message: string) => void
  wait?: (ms: number) => Promise<void>
}): RemoteTerminal {
  const wait = input.wait ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)))
  const { id: terminalId, generation } = input.terminal
  // The machine numbers a viewer's output from the sequence it first names, and opens it with the
  // terminal's current screen. It does that again for a sequence it no longer keeps, so a phone
  // that slept for an hour still comes back to the screen as it is now.
  let cursor = '0'
  let state: RemoteTerminalState | undefined
  let why: string | undefined
  let closed = false
  let paused = false
  let run = 0
  const filter = createPeerOutputFilter()

  const say = (next: RemoteTerminalState, reason?: string) => {
    if (closed || (state === next && why === reason)) return
    state = next
    why = reason
    input.onState(next, reason)
  }
  const show = (bytes: Uint8Array) => {
    if (bytes.byteLength > 0) input.onOutput(bytes)
  }

  const follow = async () => {
    run += 1
    const mine = run
    const current = () => !closed && !paused && run === mine
    let failures = 0
    while (current()) {
      let failed: unknown
      try {
        const chunk = parsePeerTerminalChunk(
          await input.send({
            v: 1,
            operation: 'peer.terminal.read',
            body: {
              terminalId,
              generation,
              fromSequence: cursor,
              waitMs: PEER_TERMINAL_MAX_WAIT_MS,
            },
          })
        )
        if (!current()) return
        if (!chunk) throw new Error('The machine sent terminal output that cannot be read.')
        const bytes = chunk.data.length > 0 ? fromBase64(chunk.data) : undefined
        if (chunk.sequence !== cursor) throw new Error('The machine skipped some terminal output.')
        if (bytes) show(filter.push(bytes))
        cursor = chunk.nextSequence
        const empty = bytes === undefined || bytes.byteLength === 0
        if (empty && chunk.closed === 'exited') {
          show(filter.flush())
          say('ended')
          return
        }
        if (empty && chunk.closed === 'lost') {
          show(filter.flush())
          failed = new Error('Output stopped arriving from the machine.')
        } else {
          failures = 0
          say('live')
        }
      } catch (error) {
        if (!current()) return
        const code = codeOf(error)
        if (code && FINAL.has(code)) {
          say('lost', messageOf(error))
          return
        }
        failed = error
      }
      if (failed === undefined) continue
      failures += 1
      if (failures > MAX_FAILURES) {
        say('lost', messageOf(failed))
        return
      }
      say(state === undefined || state === 'connecting' ? 'connecting' : 'reconnecting')
      await wait(Math.min(MAX_BACKOFF_MS, 500 * 2 ** (failures - 1)))
    }
  }

  let writes: Promise<void> = Promise.resolve()
  let writable = true
  const write = (text: string) => {
    if (closed || !text) return
    writable = true
    for (const bytes of terminalInputChunks(text))
      writes = writes.then(async () => {
        // After one unconfirmed write the rest of what was queued would land out of place.
        // Leaving the page takes nothing back: what was typed before still goes.
        if (!writable) return
        try {
          const receipt = (await input.send({
            v: 1,
            operation: 'peer.terminal.write',
            body: { terminalId, generation, data: toBase64(bytes) },
          })) as { written?: unknown } | null
          if (receipt?.written !== bytes.byteLength)
            throw new Error('The machine did not confirm all of that input.')
        } catch (error) {
          writable = false
          input.onWriteFailed(messageOf(error))
        }
      })
  }

  let targetCols = 0
  let targetRows = 0
  let sentCols = 0
  let sentRows = 0
  let resizing = false
  const resize = (cols: number, rows: number) => {
    if (closed || cols < 2 || rows < 2) return
    targetCols = cols
    targetRows = rows
    if (resizing) return
    resizing = true
    void (async () => {
      try {
        for (;;) {
          if (closed || targetCols < 2 || targetRows < 2) break
          if (targetCols === sentCols && targetRows === sentRows) break
          const nextCols = targetCols
          const nextRows = targetRows
          sentCols = nextCols
          sentRows = nextRows
          await input.send({
            v: 1,
            operation: 'dev.terminal.resize',
            body: { terminalId, expectedGeneration: generation, cols: nextCols, rows: nextRows },
            resource: { kind: 'terminal', id: terminalId, generation },
          })
        }
      } catch {
        // The program keeps its size; the next real change of size asks again.
        sentCols = 0
        sentRows = 0
      } finally {
        resizing = false
      }
    })()
  }

  say('connecting')
  void follow()
  return {
    write,
    resize,
    retry() {
      if (closed || state === 'ended') return
      say('reconnecting')
      void follow()
    },
    pause(next) {
      if (closed || paused === next) return
      paused = next
      if (!next && state !== 'ended' && state !== 'lost') void follow()
    },
    close() {
      closed = true
      run += 1
    },
  }
}

/** Whether a paste should be confirmed: more than one line runs as it lands in a shell. */
export function pasteNeedsConfirmation(text: string): boolean {
  return /[\r\n]/.test(text)
}

/** Pasted text as the terminal takes it, with every control character but tabs and newlines gone. */
export function pasteInput(text: string, bracketed: boolean): string {
  let clean = ''
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 0x0d) {
      if (index + 1 < text.length && text.charCodeAt(index + 1) === 0x0a) {
        clean += text.slice(start, index + 1)
        start = index + 2
        index += 1
      }
      continue
    }
    if (code === 0x0a) {
      clean += `${text.slice(start, index)}\r`
      start = index + 1
      continue
    }
    if ((code < 0x20 && code !== 0x09) || (code >= 0x7f && code <= 0x9f)) {
      clean += text.slice(start, index)
      start = index + 1
    }
  }
  if (start > 0) clean += text.slice(start)
  else clean = text
  return bracketed ? `\u001b[200~${clean}\u001b[201~` : clean
}

export type TouchKey = 'esc' | 'tab' | 'up' | 'down' | 'left' | 'right' | 'home' | 'end' | 'enter'

const NORMAL_TOUCH_KEYS: Readonly<Record<TouchKey, string>> = {
  esc: '\u001b',
  tab: '\t',
  enter: '\r',
  up: '\u001b[A',
  down: '\u001b[B',
  right: '\u001b[C',
  left: '\u001b[D',
  home: '\u001b[H',
  end: '\u001b[F',
}
const APPLICATION_TOUCH_KEYS: Readonly<Record<TouchKey, string>> = {
  esc: '\u001b',
  tab: '\t',
  enter: '\r',
  up: '\u001bOA',
  down: '\u001bOB',
  right: '\u001bOC',
  left: '\u001bOD',
  home: '\u001bOH',
  end: '\u001bOF',
}

/** The bytes a touch key sends, in the cursor mode the program asked for. */
export function touchKeyInput(key: TouchKey, applicationCursor: boolean): string {
  return (applicationCursor ? APPLICATION_TOUCH_KEYS : NORMAL_TOUCH_KEYS)[key]
}

/** Typed text with a sticky Ctrl or Alt applied to its first character, as a keyboard sends it. */
export function modifiedInput(text: string, modifiers: { ctrl: boolean; alt: boolean }): string {
  if (!text || (!modifiers.ctrl && !modifiers.alt)) return text
  let first = text[0]!
  if (modifiers.ctrl) {
    const code = first.toUpperCase().charCodeAt(0)
    if (code >= 0x40 && code <= 0x5f) first = String.fromCharCode(code & 0x1f)
    else if (first === ' ') first = '\u0000'
    else if (first === '?') first = '\u007f'
  }
  return `${modifiers.alt ? '\u001b' : ''}${first}${text.slice(1)}`
}
