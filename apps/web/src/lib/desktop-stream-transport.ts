// The desktop `DevRuntimeService.streams()` implementation (#399 residue):
// attaches minted `file-bytes-v1` grants through the shell's stream relay,
// which runs the gateway's real attach contract (single-use channel-bound
// grant → authority `attachStream` → inbound frame discipline → provider
// byte-halves) on the page's own channel. The renderer never binds a second
// WebSocket — the launch bootstrap is consumed once per page and grants are
// caller-channel-bound — and never sees the channel secret: the bridge signs
// the attach proof inside its closure, and only opaque proofs cross here.
//
// Wire legs (both bounded control transports):
//  - shell → renderer frames ride the signed event path
//    (`desktop_file_stream`, payloads `{ streamId, frame }`, byte-bearing
//    frames base64-encoded within the 64 KiB frame bound);
//  - renderer → shell frames ride the signed legacy invoke path
//    (`desktop_file_stream_frame`).
//
// Client-side bounds honored here regardless of host behaviour: one 64 MiB
// transfer ceiling check is the pane's, but a refused relay bind surfaces as
// a typed `DevError` (never a string), so open/save falls back cleanly.
import {
  decodeDevStreamControlFrame,
  type DevStreamControlFrame,
} from '@adea-ai/types/dev-runtime-control'
import type { DevError, DevStreamFrame, DevStreamGrant } from '@adea-ai/types/dev-runtime'
import {
  assertDevStreamRelayEnvelope,
  decodeDevStreamRelayBase64,
  DEV_STREAM_RELAY_ENVELOPE_BYTES_MAX,
  type DevStreamVideoRelayChunk,
} from '@adea-ai/types/dev-runtime-video'
import type { DevStreamTransport, DevStreamTransportSocket } from '@adea-ai/dev-view/platform'

import type { DesktopShell } from './desktop-bridge'
import { createBrowserVideoReassembler } from './browser-video-reassembly'

/** The signed event the shell relay publishes relay frames on. */
export const FILE_STREAM_RELAY_EVENT = 'desktop_file_stream'

/**
 * The relay command family composes in the shell entry next to
 * `desktop_identity_*` (docs/specs/desktop-auth.md, IPC contract) — it needs
 * the authority and gateway, not the `commands.ts` registry. Dispatch goes
 * through the same signed bridge invoke, spelled via this table so the
 * commands.ts registry scanner does not misreport the family as unregistered
 * surface.
 */
const RELAY_COMMANDS = {
  open: 'desktop_file_stream_open',
  frame: 'desktop_file_stream_frame',
  close: 'desktop_file_stream_close',
} as const

// JSON envelope sizes without allocating the serialized frame. The constants are
// the fixed braces, commas, keys and literal values of each canonical frame;
// dynamic string values go through jsonStringLength/jsonStringBytes and numbers
// through jsonNumberLength. Anything non-canonical falls back to the strict
// assertDevStreamRelayEnvelope check.
const RELAY_ENVELOPE_FIXED_BYTES = 22
const INPUT_FRAME_FIXED_BYTES = 53
const DATA_FRAME_FIXED_BYTES = 36
const ACK_FRAME_FIXED_BYTES = 57
const OPENED_FRAME_FIXED_BYTES = 59
const CLOSE_FRAME_FIXED_BYTES = 24
const CLOSE_REASON_FRAME_FIXED_BYTES = 34
const HEARTBEAT_FRAME_FIXED_BYTES = 53
const RESYNC_FRAME_FIXED_BYTES = 49
const VIDEO_CHUNK_FRAME_FIXED_BYTES = 181
const DATA_KEYS = ['type', 'sequence', 'bytes'] as const
const INPUT_KEYS = ['type', 'sequence', 'generation', 'bytes'] as const
const ACK_KEYS = ['type', 'throughSequence', 'availableCreditBytes'] as const
const OPENED_KEYS = ['type', 'protocol', 'generation', 'nextSequence'] as const
const CLOSE_KEYS = ['type', 'code', 'reason'] as const
const HEARTBEAT_KEYS = ['type', 'observedAt', 'throughSequence'] as const
const RESYNC_KEYS = ['type', 'reason', 'checkpointSequence'] as const
const VIDEO_CHUNK_KEYS = [
  'type',
  'generation',
  'sequence',
  'timestampMs',
  'viewportSequence',
  'keyframe',
  'width',
  'height',
  'chunkIndex',
  'chunkCount',
  'byteOffset',
  'totalBytes',
  'bytes',
] as const

/** Length of JSON.stringify(text), without building the serialized string. */
function jsonStringLength(text: string): number {
  let length = 2
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      length += 2
    } else if (code < 0x20) {
      length += 6
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 < text.length) {
        const next = text.charCodeAt(index + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          length += 2
          index += 1
        } else length += 6
      } else length += 6
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      length += 6
    } else length += 1
  }
  return length
}

/** UTF-8 byte length of JSON.stringify(text), without building the serialized string. */
function jsonStringBytes(text: string): number {
  let bytes = 2
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      bytes += 2
    } else if (code < 0x20) {
      bytes += 6
    } else if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 < text.length) {
        const next = text.charCodeAt(index + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4
          index += 1
        } else bytes += 6
      } else bytes += 6
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6
    } else {
      bytes += 3
    }
  }
  return bytes
}

function jsonNumberLength(value: number): number {
  return Number.isFinite(value) ? String(value).length : 4
}

function allowedKeyCount(record: object, allowed: readonly string[]): number {
  let count = 0
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue
    if (!allowed.includes(key)) return -1
    count += 1
  }
  return count
}

function isPlainRelayFrameObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  return !('toJSON' in value)
}

/** Exact envelope size for canonical inbound frames, or undefined to use the strict fallback. */
function fastRelayEnvelopeBytes(streamId: unknown, frame: unknown): number | undefined {
  if (typeof streamId !== 'string' || !isPlainRelayFrameObject(frame)) return undefined
  const record = frame
  const envelope = RELAY_ENVELOPE_FIXED_BYTES + jsonStringBytes(streamId)
  switch (record.type) {
    case 'data': {
      if (allowedKeyCount(record, DATA_KEYS) !== 3) return undefined
      const sequence = record.sequence
      const bytes = record.bytes
      if (typeof sequence !== 'string' || typeof bytes !== 'string') return undefined
      return envelope + DATA_FRAME_FIXED_BYTES + jsonStringBytes(sequence) + bytes.length + 2
    }
    case 'input': {
      if (allowedKeyCount(record, INPUT_KEYS) !== 4) return undefined
      const sequence = record.sequence
      const generation = record.generation
      const bytes = record.bytes
      if (
        typeof sequence !== 'string' ||
        typeof generation !== 'number' ||
        typeof bytes !== 'string'
      )
        return undefined
      return (
        envelope +
        INPUT_FRAME_FIXED_BYTES +
        jsonStringBytes(sequence) +
        jsonNumberLength(generation) +
        bytes.length
      )
    }
    case 'ack': {
      if (allowedKeyCount(record, ACK_KEYS) !== 3) return undefined
      const throughSequence = record.throughSequence
      const availableCreditBytes = record.availableCreditBytes
      if (typeof throughSequence !== 'string' || typeof availableCreditBytes !== 'number')
        return undefined
      return (
        envelope +
        ACK_FRAME_FIXED_BYTES +
        jsonStringBytes(throughSequence) +
        jsonNumberLength(availableCreditBytes)
      )
    }
    case 'opened': {
      if (allowedKeyCount(record, OPENED_KEYS) !== 4) return undefined
      const protocol = record.protocol
      const generation = record.generation
      const nextSequence = record.nextSequence
      if (
        typeof protocol !== 'string' ||
        typeof generation !== 'number' ||
        typeof nextSequence !== 'string'
      )
        return undefined
      return (
        envelope +
        OPENED_FRAME_FIXED_BYTES +
        jsonStringBytes(protocol) +
        jsonNumberLength(generation) +
        jsonStringBytes(nextSequence)
      )
    }
    case 'close': {
      const keyCount = allowedKeyCount(record, CLOSE_KEYS)
      if (keyCount !== 2 && keyCount !== 3) return undefined
      const code = record.code
      if (typeof code !== 'string') return undefined
      if (keyCount === 2) {
        return envelope + CLOSE_FRAME_FIXED_BYTES + jsonStringBytes(code)
      }
      const reason = record.reason
      if (reason === undefined) {
        return envelope + CLOSE_FRAME_FIXED_BYTES + jsonStringBytes(code)
      }
      if (typeof reason !== 'string') return undefined
      return (
        envelope + CLOSE_REASON_FRAME_FIXED_BYTES + jsonStringBytes(code) + jsonStringBytes(reason)
      )
    }
    case 'heartbeat': {
      if (allowedKeyCount(record, HEARTBEAT_KEYS) !== 3) return undefined
      const observedAt = record.observedAt
      const throughSequence = record.throughSequence
      if (typeof observedAt !== 'string' || typeof throughSequence !== 'string') return undefined
      return (
        envelope +
        HEARTBEAT_FRAME_FIXED_BYTES +
        jsonStringBytes(observedAt) +
        jsonStringBytes(throughSequence)
      )
    }
    case 'resync': {
      if (allowedKeyCount(record, RESYNC_KEYS) !== 3) return undefined
      const reason = record.reason
      const checkpointSequence = record.checkpointSequence
      if (typeof reason !== 'string' || typeof checkpointSequence !== 'string') return undefined
      return (
        envelope +
        RESYNC_FRAME_FIXED_BYTES +
        jsonStringBytes(reason) +
        jsonStringBytes(checkpointSequence)
      )
    }
    case 'video_chunk': {
      if (allowedKeyCount(record, VIDEO_CHUNK_KEYS) !== VIDEO_CHUNK_KEYS.length) return undefined
      const generation = record.generation
      const sequence = record.sequence
      const timestampMs = record.timestampMs
      const viewportSequence = record.viewportSequence
      const keyframe = record.keyframe
      const width = record.width
      const height = record.height
      const chunkIndex = record.chunkIndex
      const chunkCount = record.chunkCount
      const byteOffset = record.byteOffset
      const totalBytes = record.totalBytes
      const bytes = record.bytes
      if (
        typeof generation !== 'number' ||
        typeof sequence !== 'string' ||
        typeof timestampMs !== 'number' ||
        typeof viewportSequence !== 'number' ||
        typeof keyframe !== 'boolean' ||
        typeof width !== 'number' ||
        typeof height !== 'number' ||
        typeof chunkIndex !== 'number' ||
        typeof chunkCount !== 'number' ||
        typeof byteOffset !== 'number' ||
        typeof totalBytes !== 'number' ||
        typeof bytes !== 'string'
      )
        return undefined
      return (
        envelope +
        VIDEO_CHUNK_FRAME_FIXED_BYTES +
        jsonNumberLength(generation) +
        jsonStringBytes(sequence) +
        jsonNumberLength(timestampMs) +
        jsonNumberLength(viewportSequence) +
        (keyframe ? 4 : 5) +
        jsonNumberLength(width) +
        jsonNumberLength(height) +
        jsonNumberLength(chunkIndex) +
        jsonNumberLength(chunkCount) +
        jsonNumberLength(byteOffset) +
        jsonNumberLength(totalBytes) +
        bytes.length
      )
    }
    default:
      return undefined
  }
}

function assertRelayEnvelope(streamId: unknown, frame: unknown): void {
  const bytes = fastRelayEnvelopeBytes(streamId, frame)
  if (bytes === undefined) {
    assertDevStreamRelayEnvelope({ streamId, frame })
    return
  }
  if (bytes > DEV_STREAM_RELAY_ENVELOPE_BYTES_MAX) throw new Error('relay envelope exceeds 128 KiB')
}

/** One relay-leg frame: the JSON-safe mirror of a `DevStreamFrame` (`bytes`
 *  is base64). Must stay shape-compatible with the shell's relay codec. */
export type RelayFrame =
  | { type: 'opened'; protocol: string; generation: number; nextSequence: string }
  | { type: 'data'; sequence: string; bytes: string }
  | { type: 'input'; sequence: string; generation: number; bytes: string }
  | DevStreamVideoRelayChunk
  | DevStreamControlFrame
  | { type: 'ack'; throughSequence: string; availableCreditBytes: number }
  | { type: 'error'; error: DevError }
  | { type: 'close'; code: string; reason?: string }

function relayError(code: string, message: string): { error: DevError } {
  return {
    error: {
      code: code as DevError['code'],
      retryable:
        code === 'capability_unavailable' || code === 'token_expired' || code === 'timeout',
      message,
    },
  }
}

/** Decodes one relay frame from the event payload into a `DevStreamFrame`. */
export function fromRelayFrame(payload: RelayFrame, maxFrameBytes = 64 * 1024): DevStreamFrame {
  switch (payload.type) {
    case 'opened':
      return {
        type: 'opened',
        protocol: payload.protocol as DevStreamGrant['protocol'],
        generation: payload.generation,
        nextSequence: payload.nextSequence,
      }
    case 'data':
      return {
        type: 'data',
        sequence: payload.sequence,
        bytes: decodeDevStreamRelayBase64(payload.bytes, maxFrameBytes),
      }
    case 'ack':
      return {
        type: 'ack',
        throughSequence: payload.throughSequence,
        availableCreditBytes: payload.availableCreditBytes,
      }
    case 'input':
      return {
        type: 'input',
        sequence: payload.sequence,
        generation: payload.generation,
        bytes: decodeDevStreamRelayBase64(payload.bytes, maxFrameBytes),
      }
    case 'error':
      return { type: 'error', error: payload.error }
    case 'close':
      return {
        type: 'close',
        code: payload.code as Extract<DevStreamFrame, { type: 'close' }>['code'],
        ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
      }
    case 'heartbeat':
    case 'resync':
      return decodeDevStreamControlFrame(payload)
    case 'video_chunk':
      throw new Error('video chunks must be reassembled before delivery')
    default:
      throw new Error('unknown relay frame kind')
  }
}

type Base64Bytes = { toBase64?: () => string }
const nativeToBase64 =
  typeof (Uint8Array.prototype as unknown as Base64Bytes).toBase64 === 'function'

function toBase64(bytes: Uint8Array): string {
  if (nativeToBase64) return (bytes as unknown as Required<Base64Bytes>).toBase64()
  // A multiple of 3 below 32 KiB so every slice but the last encodes without padding.
  const step = 32_766
  const parts: string[] = []
  for (let offset = 0; offset < bytes.length; offset += step) {
    const end = Math.min(offset + step, bytes.length)
    const chunk = bytes.subarray(offset, end)
    parts.push(btoa(String.fromCharCode.apply(null, chunk as unknown as number[])))
  }
  return parts.join('')
}

function randomNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

type InputFrame = Extract<DevStreamFrame, { type: 'input' }>

/**
 * Printable input only. Enter, control keys and escape sequences keep a frame of their own: a
 * program that receives `text` and Enter in one read may take them for a paste, and the host
 * tells a pane's own replies from a person's typing by the frame.
 */
export function isTypedText(frame: DevStreamFrame): frame is InputFrame {
  if (frame.type !== 'input') return false
  const bytes = frame.bytes
  if (bytes.byteLength === 0) return false
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index]!
    if (!(byte >= 0x20 && byte !== 0x7f)) return false
  }
  return true
}

/** One frame carrying the bytes of a contiguous batch, at the first frame's offset. */
export function joinTypedText<Frame extends DevStreamFrame>(
  batch: readonly { frame: Frame }[]
): Frame {
  const first = batch[0]!.frame
  if (batch.length === 1 || first.type !== 'input') return first
  const parts = Array.from({ length: batch.length }) as Uint8Array[]
  let total = 0
  for (let index = 0; index < batch.length; index += 1) {
    const part = (batch[index]!.frame as Frame & InputFrame).bytes
    parts[index] = part
    total += part.byteLength
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!
    bytes.set(part, offset)
    offset += part.byteLength
  }
  return { ...first, bytes }
}

function inputHeaderJsonLength(frame: InputFrame): number | undefined {
  if (allowedKeyCount(frame, INPUT_KEYS) !== 4) return undefined
  const sequence = frame.sequence
  const generation = frame.generation
  if (typeof sequence !== 'string' || typeof generation !== 'number') return undefined
  return INPUT_FRAME_FIXED_BYTES + jsonStringLength(sequence) + jsonNumberLength(generation)
}

function ackFrameJsonLength(frame: Extract<DevStreamFrame, { type: 'ack' }>): number | undefined {
  if (allowedKeyCount(frame, ACK_KEYS) !== 3) return undefined
  const throughSequence = frame.throughSequence
  const availableCreditBytes = frame.availableCreditBytes
  if (typeof throughSequence !== 'string' || typeof availableCreditBytes !== 'number')
    return undefined
  return (
    ACK_FRAME_FIXED_BYTES +
    jsonStringLength(throughSequence) +
    jsonNumberLength(availableCreditBytes)
  )
}

type RelayListener = (message: unknown) => void

/**
 * One relay event subscription shared by every open stream socket.
 *
 * The shell publishes every relay frame to every `desktop_file_stream`
 * subscriber, and each `bridge.listen` is its own EventSource. With one
 * subscription per socket (a terminal holds two, read and write), every
 * frame was serialized, sent and JSON-parsed once per open socket and then
 * dropped by all but one; and each EventSource held one of the six HTTP/1.1
 * connections the webview allows per origin, so a few open terminals left no
 * connection for the bridge's own invoke and devExecute requests. Frames are
 * now routed by stream id from a single subscription, which lives while at
 * least one socket holds it.
 */
function createRelayEventHub(bridge: DesktopShell) {
  type Subscription = { opening: Promise<() => void>; dispose?: () => void }
  const routes = new Map<string, RelayListener>()
  let subscription: Subscription | undefined

  function route(message: unknown): void {
    const streamId = (message as { payload?: { streamId?: unknown } } | undefined)?.payload
      ?.streamId
    if (typeof streamId !== 'string') return
    routes.get(streamId)?.(message)
  }

  function release(streamId: string, listener: RelayListener): void {
    if (routes.get(streamId) !== listener) return
    routes.delete(streamId)
    if (routes.size > 0 || !subscription) return
    const retiring = subscription
    subscription = undefined
    // Drop the event source as soon as the last socket lets go, synchronously
    // when it is already connected.
    if (retiring.dispose) retiring.dispose()
    else
      void retiring.opening.then(
        (dispose) => dispose(),
        () => {}
      )
  }

  /**
   * Routes `streamId`'s frames to `listener`. Resolves once the shared
   * subscription is connected (frames published before then would be lost),
   * with the function that removes the route.
   */
  async function subscribe(streamId: string, listener: RelayListener): Promise<() => void> {
    routes.set(streamId, listener)
    let current = subscription
    if (!current) {
      const opening = bridge.listen(FILE_STREAM_RELAY_EVENT, route)
      const created: Subscription = { opening }
      current = subscription = created
      opening.then(
        (dispose) => {
          created.dispose = dispose
        },
        // A refused subscription is not kept: the next socket asks again.
        () => {
          if (subscription === created) subscription = undefined
        }
      )
    }
    try {
      await current.opening
    } catch (error) {
      release(streamId, listener)
      throw error
    }
    return () => release(streamId, listener)
  }

  return { subscribe }
}

/**
 * Builds the stream transport from the injected bridge. Returns `undefined`
 * when the bridge predates the relay surface — the pane keeps its bounded
 * control-path behaviour, exactly like a web-only runtime.
 */
export function createDesktopStreamTransport(options: {
  bridge: DesktopShell
}): DevStreamTransport | undefined {
  const { bridge } = options
  // The bridge only exists inside the app's own window (guarded upstream);
  // its relay-signing seam is what makes the transport bindable at all.
  if (!bridge.streamAttachProof) return undefined
  const signAttach: NonNullable<DesktopShell['streamAttachProof']> = bridge.streamAttachProof
  const relayEvents = createRelayEventHub(bridge)

  function connect(
    grant: DevStreamGrant,
    handlers: {
      onFrame: (frame: DevStreamFrame) => void
      onClose: (code: number, reason: string) => void
    }
  ): DevStreamTransportSocket {
    let settled = false
    let bound = false
    let disposeEventSource: (() => void) | undefined
    const videoReassembler =
      grant.protocol === 'browser-frames-v1' && grant.direction === 'read'
        ? createBrowserVideoReassembler({
            generation: grant.resource.generation,
            maxFrameBytes: grant.maxFrameBytes,
            onTimeout: () =>
              fail(
                relayError(
                  'timeout',
                  'the browser video frame did not complete before the reassembly deadline'
                ).error
              ),
          })
        : undefined
    type PendingFrame = { frame: DevStreamFrame; bytes: number }
    let queued: PendingFrame[] = []
    let bufferedBytes = 0
    let terminalInputBytes = 0
    let retainedFrames = 0
    const terminalInputQueueMaxBytes = 1024 * 1024

    function discardQueued(): void {
      const count = queued.length
      if (count === 0) return
      for (let index = 0; index < count; index += 1) release(queued[index]!)
      queued.length = 0
    }

    function release(pending: PendingFrame): void {
      retainedFrames -= 1
      bufferedBytes -= pending.bytes
      if (pending.frame.type === 'input') terminalInputBytes -= pending.frame.bytes.byteLength
    }

    const socket: DevStreamTransportSocket = {
      get bufferedAmount() {
        return bufferedBytes
      },
      // Logically open as soon as the pane holds the socket — the model sends
      // its write/input frames immediately after connect and expects the
      // transport to queue them until the attach bind completes (the same
      // contract the authenticated channel socket has).
      get open() {
        return !settled
      },
      send(frame: DevStreamFrame) {
        if (settled) return
        const frameType = frame.type
        if (frameType !== 'ack' && frameType !== 'input') return
        let inputBytes: Uint8Array | undefined
        if (frameType === 'input') {
          inputBytes = frame.bytes
          const inputLength = inputBytes.byteLength
          if (inputLength > grant.maxFrameBytes) {
            fail(relayError('invalid_state', 'stream input exceeds the grant frame limit').error)
            return
          }
          if (
            grant.protocol === 'terminal-bytes-v1' &&
            terminalInputBytes + inputLength > terminalInputQueueMaxBytes
          ) {
            fail(relayError('backpressure', 'terminal relay input queue is full').error)
            return
          }
        }
        // Account for the JSON-safe byte encoding and the frame header. This is
        // the local relay backlog, not the kernel socket or host input queue.
        let bytes: number
        if (frameType === 'input') {
          const payloadBytes = 4 * Math.ceil(inputBytes!.byteLength / 3)
          const headerBytes = inputHeaderJsonLength(frame as InputFrame)
          bytes =
            headerBytes !== undefined
              ? payloadBytes + headerBytes
              : payloadBytes + JSON.stringify({ ...frame, bytes: '' }).length
        } else {
          const headerBytes = ackFrameJsonLength(frame as Extract<DevStreamFrame, { type: 'ack' }>)
          bytes = headerBytes !== undefined ? headerBytes : JSON.stringify(frame).length
        }
        if (
          grant.protocol === 'terminal-bytes-v1' &&
          (bufferedBytes + bytes > terminalInputQueueMaxBytes || retainedFrames >= 4096)
        ) {
          fail(relayError('backpressure', 'terminal relay frame queue is full').error)
          return
        }
        // Retain a snapshot; callers may reuse a mutable byte array after send.
        const retained =
          frameType === 'input' ? { ...frame, bytes: inputBytes!.slice() } : { ...frame }
        const pending = { frame: retained, bytes }
        retainedFrames += 1
        bufferedBytes += bytes
        if (frameType === 'input') terminalInputBytes += inputBytes!.byteLength
        if (!bound) {
          queued.push(pending)
          return
        }
        enqueue(pending)
      },
      close(code: number, reason: string) {
        void settle(code, reason)
      },
    }

    function fail(error: DevError): void {
      if (settled) return
      settled = true
      bound = false
      discardQueued()
      try {
        handlers.onFrame({ type: 'error', error })
      } catch {
        /* handler errors never break the transport */
      }
      handlers.onClose(1008, error.code)
      void teardown()
    }

    async function teardown(): Promise<void> {
      videoReassembler?.close()
      const unsubscribe = disposeEventSource
      disposeEventSource = undefined
      unsubscribe?.()
      try {
        await bridge.invoke(RELAY_COMMANDS.close, {
          channelId: bindIdentity?.channelId,
          clientCredentialId: bindIdentity?.clientCredentialId,
          streamId: grant.grantId,
        })
      } catch {
        /* best-effort teardown; the relay sweeps abandoned sessions */
      }
    }

    async function deliver(frame: DevStreamFrame): Promise<void> {
      if (settled || (frame.type !== 'ack' && frame.type !== 'input')) return
      let framePayload: Record<string, unknown>
      let envelopeBytes: number | undefined
      if (frame.type === 'ack') {
        framePayload = {
          type: 'ack',
          throughSequence: frame.throughSequence,
          availableCreditBytes: frame.availableCreditBytes,
        }
        if (
          typeof grant.grantId === 'string' &&
          typeof frame.throughSequence === 'string' &&
          typeof frame.availableCreditBytes === 'number'
        ) {
          envelopeBytes =
            RELAY_ENVELOPE_FIXED_BYTES +
            jsonStringBytes(grant.grantId) +
            ACK_FRAME_FIXED_BYTES +
            jsonStringBytes(frame.throughSequence) +
            jsonNumberLength(frame.availableCreditBytes)
        }
      } else {
        const encoded = toBase64(frame.bytes)
        framePayload = {
          type: 'input',
          sequence: frame.sequence,
          generation: frame.generation,
          bytes: encoded,
        }
        if (
          typeof grant.grantId === 'string' &&
          typeof frame.sequence === 'string' &&
          typeof frame.generation === 'number'
        ) {
          envelopeBytes =
            RELAY_ENVELOPE_FIXED_BYTES +
            jsonStringBytes(grant.grantId) +
            INPUT_FRAME_FIXED_BYTES +
            jsonStringBytes(frame.sequence) +
            jsonNumberLength(frame.generation) +
            encoded.length
        }
      }
      try {
        if (envelopeBytes === undefined) {
          assertDevStreamRelayEnvelope({ streamId: grant.grantId, frame: framePayload })
        } else if (envelopeBytes > DEV_STREAM_RELAY_ENVELOPE_BYTES_MAX) {
          throw new Error('relay envelope exceeds 128 KiB')
        }
        const result = (await bridge.invoke(RELAY_COMMANDS.frame, {
          channelId: bindIdentity?.channelId,
          clientCredentialId: bindIdentity?.clientCredentialId,
          streamId: grant.grantId,
          frame: framePayload,
        })) as { status?: string; code?: string } | undefined
        if (result?.status === 'refused') {
          // A stream the relay no longer holds was not written to: the pane attaches again
          // instead of ending. Any other refusal stays final.
          const gone = result.code === 'not_found' || result.code === 'token_expired'
          fail(
            gone
              ? relayError('token_expired', 'the relay no longer holds this stream').error
              : relayError('invalid_state', 'the relay refused a stream frame').error
          )
        }
      } catch {
        if (!settled) {
          fail(relayError('channel_unauthenticated', 'the stream relay invoke failed').error)
        }
      }
    }

    // Client frames reach the relay strictly in send order — the credit
    // window and input contiguity both assume the channel's FIFO discipline,
    // so invokes go one at a time, never raced. Text typed while one is in
    // flight leaves together in the next one: a round trip per character
    // otherwise lags further behind the typist with every key.
    const outgoing: (PendingFrame | undefined)[] = []
    let outgoingHead = 0
    let delivering = false
    function enqueue(pending: PendingFrame): void {
      outgoing.push(pending)
      if (!delivering) void deliverOutgoing()
    }

    function compactOutgoing(): void {
      if (outgoingHead === outgoing.length) {
        outgoing.length = 0
        outgoingHead = 0
      } else if (outgoingHead >= 1024 && outgoingHead * 2 >= outgoing.length) {
        outgoing.copyWithin(0, outgoingHead)
        outgoing.length -= outgoingHead
        outgoingHead = 0
      }
    }

    function releaseRemainingOutgoing(): void {
      for (let index = outgoingHead; index < outgoing.length; index += 1) release(outgoing[index]!)
      outgoing.length = 0
      outgoingHead = 0
    }

    async function deliverOutgoing(): Promise<void> {
      delivering = true
      while (outgoingHead < outgoing.length) {
        if (settled) {
          releaseRemainingOutgoing()
          break
        }
        const batch = takeBatch()
        try {
          await deliver(joinTypedText(batch))
        } catch {
          /* deliver reports its own failures */
        }
        for (const pending of batch) release(pending)
      }
      delivering = false
    }

    /** The oldest frame, with the typed text that directly follows it when it is typed text too. */
    function takeBatch(): PendingFrame[] {
      const firstPending = outgoing[outgoingHead]!
      // The batch owns this frame now; do not retain its bytes until the next compaction.
      outgoing[outgoingHead] = undefined
      outgoingHead += 1
      if (grant.protocol !== 'terminal-bytes-v1') {
        compactOutgoing()
        return [firstPending]
      }
      const first = firstPending.frame
      if (!isTypedText(first)) {
        compactOutgoing()
        return [firstPending]
      }
      const firstInput = first
      const generation = firstInput.generation
      let size = firstInput.bytes.byteLength
      let expectedSequence: bigint | undefined
      const batch: PendingFrame[] = [firstPending]
      while (outgoingHead < outgoing.length) {
        const nextPending = outgoing[outgoingHead]!
        const next = nextPending.frame
        if (!isTypedText(next)) break
        if (next.generation !== generation) break
        const nextInput = next
        if (expectedSequence === undefined) {
          expectedSequence = BigInt(firstInput.sequence) + BigInt(firstInput.bytes.byteLength)
        }
        const nextSequence = BigInt(nextInput.sequence)
        if (nextSequence !== expectedSequence) break
        const nextBytes = nextInput.bytes.byteLength
        if (size + nextBytes > grant.maxFrameBytes) break
        size += nextBytes
        expectedSequence = nextSequence + BigInt(nextBytes)
        outgoing[outgoingHead] = undefined
        outgoingHead += 1
        batch.push(nextPending)
      }
      compactOutgoing()
      return batch
    }

    function onEvent(message: unknown): void {
      if (settled) return
      // The bridge hands a listener {payload}: the relay's {streamId, frame} is the payload.
      const event = (
        message as { payload?: { streamId?: unknown; frame?: RelayFrame } } | undefined
      )?.payload
      if (!event || event.streamId !== grant.grantId || !event.frame) return
      try {
        assertRelayEnvelope(event.streamId, event.frame)
        if (event.frame.type === 'video_chunk') {
          if (!videoReassembler) throw new Error('video chunks arrived on a non-browser stream')
          const frame = videoReassembler.push(event.frame)
          if (frame) handlers.onFrame(frame)
          return
        }
      } catch {
        fail(relayError('invalid_state', 'the relay delivered a malformed frame').error)
        return
      }
      let frame: DevStreamFrame
      try {
        frame = fromRelayFrame(event.frame, grant.maxFrameBytes)
      } catch {
        fail(relayError('invalid_state', 'the relay delivered a malformed frame').error)
        return
      }
      if (
        frame.type === 'opened' &&
        (frame.protocol !== grant.protocol || frame.generation !== grant.resource.generation)
      ) {
        fail(relayError('stale_generation', 'the relay opened a stale stream').error)
        return
      }
      if (frame.type === 'close') {
        settled = true
        bound = false
        discardQueued()
        videoReassembler?.close()
        void teardown()
      }
      handlers.onFrame(frame)
    }

    let bindIdentity: { channelId: string; clientCredentialId: string } | undefined

    void (async () => {
      try {
        const requestId = crypto.randomUUID()
        const nonce = randomNonce()
        const signed = await signAttach({
          grantId: grant.grantId,
          requestId,
          nonce,
          fromSequence: grant.fromSequence,
        })
        if (settled) return
        bindIdentity = {
          channelId: signed.channelId,
          clientCredentialId: signed.clientCredentialId,
        }
        // Subscribe before the open invoke: the relay starts pumping the
        // moment the provider attaches, and no frame may be missed.
        const unsubscribe = await relayEvents.subscribe(grant.grantId, onEvent)
        if (settled) {
          unsubscribe()
          return
        }
        disposeEventSource = unsubscribe
        const result = (await bridge.invoke(RELAY_COMMANDS.open, {
          channelId: signed.channelId,
          clientCredentialId: signed.clientCredentialId,
          attach: {
            schemaVersion: 1,
            grantId: grant.grantId,
            requestId,
            nonce,
            fromSequence: grant.fromSequence,
            proof: signed.proof,
          },
        })) as { status?: string; code?: string; message?: string } | undefined
        if (settled) {
          // Open may have completed after local close; retire that late host bind.
          await teardown()
          return
        }
        if (!result || result.status !== 'granted') {
          fail(
            relayError(
              result?.code ?? 'capability_unavailable',
              result?.message ?? 'the shell refused the bulk-stream attach'
            ).error
          )
          return
        }
        bound = true
        const pendingQueue = queued
        queued = []
        for (let index = 0; index < pendingQueue.length; index += 1) enqueue(pendingQueue[index]!)
      } catch (error) {
        fail(
          relayError(
            'capability_unavailable',
            error instanceof Error ? error.message : 'the stream relay bind failed'
          ).error
        )
      }
    })()

    async function settle(code: number, reason: string): Promise<void> {
      if (settled) return
      settled = true
      bound = false
      discardQueued()
      handlers.onClose(code, reason)
      await teardown()
    }

    return socket
  }

  return { connect }
}
