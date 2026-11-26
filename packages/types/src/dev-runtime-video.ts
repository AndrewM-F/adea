import {
  exactKeys,
  fail,
  finiteNumber,
  integerValue,
  record,
  stringValue,
  uint64Pattern,
} from './dev-runtime-validation-internal'
import type { BrowserVideoPage, DevStreamFrame } from './dev-runtime'

export const DEV_STREAM_RELAY_ENVELOPE_BYTES_MAX = 128 * 1024
export const BROWSER_VIDEO_RELAY_CHUNK_BYTES_MAX = 64 * 1024
export const BROWSER_VIDEO_RELAY_CHUNKS_MAX = 128
export const BROWSER_VIDEO_FRAME_BYTES_MAX = 8 * 1024 * 1024
export const BROWSER_VIDEO_DIMENSION_MAX = 4096

export type DevStreamVideoFrame = Extract<DevStreamFrame, { type: 'video' }>

/** JSON-safe video payload used only on the authenticated shell relay event. */
export type DevStreamVideoRelayChunk = Readonly<{
  type: 'video_chunk'
  generation: number
  sequence: string
  timestampMs: number
  viewportSequence: number
  keyframe: boolean
  width: number
  height: number
  chunkIndex: number
  chunkCount: number
  byteOffset: number
  totalBytes: number
  bytes: string
  /** Only on the first chunk of a frame. */
  page?: BrowserVideoPage
}>

/** The largest scroll offset or document size a frame's page state may report (CSS pixels). */
const BROWSER_PAGE_EXTENT_MAX = 10_000_000

/** Validates a video frame's optional page state (see `BrowserVideoPage`). */
function decodeBrowserVideoPage(value: unknown, path: string): BrowserVideoPage {
  const item = record(value, path)
  exactKeys(
    item,
    ['scrollX', 'scrollY', 'scale'],
    ['contentWidth', 'contentHeight', 'inputSequence', 'surfaceWidth', 'surfaceHeight'],
    path
  )
  finiteNumber(item.scrollX, `${path}.scrollX`, -BROWSER_PAGE_EXTENT_MAX, BROWSER_PAGE_EXTENT_MAX)
  finiteNumber(item.scrollY, `${path}.scrollY`, -BROWSER_PAGE_EXTENT_MAX, BROWSER_PAGE_EXTENT_MAX)
  finiteNumber(item.scale, `${path}.scale`, 0.01, 100)
  if (item.contentWidth !== undefined)
    integerValue(item.contentWidth, `${path}.contentWidth`, 0, BROWSER_PAGE_EXTENT_MAX)
  if (item.contentHeight !== undefined)
    integerValue(item.contentHeight, `${path}.contentHeight`, 0, BROWSER_PAGE_EXTENT_MAX)
  if (item.inputSequence !== undefined)
    integerValue(item.inputSequence, `${path}.inputSequence`, 0, Number.MAX_SAFE_INTEGER)
  // Both or neither: the surface the frame's pixels show when it is larger than the page.
  if ((item.surfaceWidth === undefined) !== (item.surfaceHeight === undefined))
    fail(`${path}.surfaceWidth`, 'expected surfaceWidth and surfaceHeight together')
  if (item.surfaceWidth !== undefined)
    integerValue(item.surfaceWidth, `${path}.surfaceWidth`, 1, BROWSER_VIDEO_DIMENSION_MAX)
  if (item.surfaceHeight !== undefined)
    integerValue(item.surfaceHeight, `${path}.surfaceHeight`, 1, BROWSER_VIDEO_DIMENSION_MAX)
  return value as BrowserVideoPage
}

const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
/** Sextet per char code (255 = not in the alphabet), so decode is one array read per char. */
const base64Codes = (() => {
  const codes = new Uint8Array(128).fill(255)
  for (let index = 0; index < base64Alphabet.length; index += 1)
    codes[base64Alphabet.charCodeAt(index)] = index
  return codes
})()

type NativeBase64 = {
  fromBase64?: (text: string, options?: { lastChunkHandling?: 'strict' }) => Uint8Array
}
type NativeBase64Bytes = { toBase64?: () => string }
const nativeFromBase64 = (Uint8Array as unknown as NativeBase64).fromBase64
const nativeToBase64 =
  typeof (Uint8Array.prototype as unknown as NativeBase64Bytes).toBase64 === 'function'

function relayBase64ByteLength(value: unknown, maxBytes: number, path: string): number {
  const text = stringValue(value, path, 4, Math.ceil(maxBytes / 3) * 4)
  if (
    text.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)
  )
    fail(path, 'expected canonical base64')
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0
  const byteLength = (text.length / 4) * 3 - padding
  if (byteLength <= 0 || byteLength > maxBytes) fail(path, 'base64 payload exceeds the bound')
  const finalValue = base64Codes[text.charCodeAt(text.length - padding - 1) & 0x7f]!
  if (
    finalValue > 63 ||
    (padding === 2 && (finalValue & 0x0f) !== 0) ||
    (padding === 1 && (finalValue & 0x03) !== 0)
  )
    fail(path, 'expected canonical base64 padding')
  return byteLength
}

/**
 * Strictly decodes standard base64 and refuses permissive Buffer/atob input.
 *
 * Every terminal output frame and every browser video chunk crosses the relay
 * through here, once per 64 KiB. The canonical-alphabet check runs first; the
 * decode itself is the engine's native one where it exists, else a char-code
 * table (the earlier per-char Map lookup cost about 10x more).
 */
export function decodeDevStreamRelayBase64(value: unknown, maxBytes: number): Uint8Array {
  const byteLength = relayBase64ByteLength(value, maxBytes, 'relay bytes')
  const text = value as string
  if (nativeFromBase64) {
    const decoded = nativeFromBase64(text, { lastChunkHandling: 'strict' })
    if (decoded.byteLength !== byteLength) fail('relay bytes', 'expected canonical base64')
    return decoded
  }
  return decodeRelayBase64Portable(text, byteLength)
}

/** The portable decode, for engines without `Uint8Array.fromBase64`. Input is pre-validated. */
export function decodeRelayBase64Portable(text: string, byteLength: number): Uint8Array {
  const output = new Uint8Array(byteLength)
  const codes = base64Codes
  let offset = 0
  for (let index = 0; index < text.length; index += 4) {
    const a = codes[text.charCodeAt(index) & 0x7f]!
    const b = codes[text.charCodeAt(index + 1) & 0x7f]!
    const c3 = text.charCodeAt(index + 2)
    const d3 = text.charCodeAt(index + 3)
    const c = c3 === 61 ? 0 : codes[c3 & 0x7f]!
    const d = d3 === 61 ? 0 : codes[d3 & 0x7f]!
    if ((a | b | c | d) > 63) fail('relay bytes', 'expected canonical base64')
    const packed = (a << 18) | (b << 12) | (c << 6) | d
    if (offset < byteLength) output[offset++] = (packed >> 16) & 0xff
    if (offset < byteLength) output[offset++] = (packed >> 8) & 0xff
    if (offset < byteLength) output[offset++] = packed & 0xff
  }
  return output
}

function encodeRelayBase64(bytes: Uint8Array): string {
  if (nativeToBase64) return (bytes as unknown as Required<NativeBase64Bytes>).toBase64()
  return encodeRelayBase64Portable(bytes)
}

/**
 * The portable encode: btoa over 32 KiB binary-string slices. An 8 MiB video
 * frame used to be built one character at a time (about 11M string appends).
 */
export function encodeRelayBase64Portable(bytes: Uint8Array): string {
  // A multiple of 3 below 32 KiB, so every slice but the last encodes without padding.
  const step = 32_766
  const parts: string[] = []
  for (let index = 0; index < bytes.length; index += step) {
    const slice = bytes.subarray(index, Math.min(index + step, bytes.length))
    parts.push(btoa(String.fromCharCode.apply(null, slice as unknown as number[])))
  }
  return parts.join('')
}

/** Validates the bounded browser frame without loading the full runtime registry. */
export function decodeDevStreamVideoFrame(value: unknown): DevStreamVideoFrame {
  const item = record(value, 'stream frame')
  exactKeys(
    item,
    [
      'type',
      'sequence',
      'timestampMs',
      'generation',
      'viewportSequence',
      'width',
      'height',
      'keyframe',
      'bytes',
    ],
    ['page'],
    'stream frame'
  )
  if (item.type !== 'video') fail('stream frame.type', 'expected video')
  if (item.page !== undefined) decodeBrowserVideoPage(item.page, 'stream frame.page')
  const sequence = stringValue(item.sequence, 'stream frame.sequence', 1, 64)
  if (!uint64Pattern.test(sequence))
    fail('stream frame.sequence', 'expected canonical uint64 string')
  integerValue(item.timestampMs, 'stream frame.timestampMs', 0)
  integerValue(item.generation, 'stream frame.generation', 0)
  integerValue(item.viewportSequence, 'stream frame.viewportSequence', 0)
  integerValue(item.width, 'stream frame.width', 1, BROWSER_VIDEO_DIMENSION_MAX)
  integerValue(item.height, 'stream frame.height', 1, BROWSER_VIDEO_DIMENSION_MAX)
  if (typeof item.keyframe !== 'boolean') fail('stream frame.keyframe', 'expected boolean')
  if (!(item.bytes instanceof Uint8Array)) fail('stream frame.bytes', 'expected Uint8Array')
  if (item.bytes.byteLength === 0 || item.bytes.byteLength > BROWSER_VIDEO_FRAME_BYTES_MAX)
    fail('stream frame.bytes', 'video frame exceeds 8 MiB')
  return value as DevStreamVideoFrame
}

export function encodeDevStreamVideoRelayChunks(
  frame: DevStreamVideoFrame
): readonly DevStreamVideoRelayChunk[] {
  const valid = decodeDevStreamVideoFrame(frame)
  const totalBytes = valid.bytes.byteLength
  if (totalBytes === 0 || totalBytes > BROWSER_VIDEO_FRAME_BYTES_MAX)
    fail('video frame.bytes', 'video frame exceeds 8 MiB')
  const chunkCount = Math.ceil(totalBytes / BROWSER_VIDEO_RELAY_CHUNK_BYTES_MAX)
  if (chunkCount > BROWSER_VIDEO_RELAY_CHUNKS_MAX)
    fail('video frame.bytes', 'video frame exceeds 128 chunks')
  const chunks: DevStreamVideoRelayChunk[] = []
  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    const byteOffset = chunkIndex * BROWSER_VIDEO_RELAY_CHUNK_BYTES_MAX
    const bytes = valid.bytes.subarray(
      byteOffset,
      Math.min(byteOffset + BROWSER_VIDEO_RELAY_CHUNK_BYTES_MAX, totalBytes)
    )
    chunks.push({
      type: 'video_chunk',
      generation: valid.generation,
      sequence: valid.sequence,
      timestampMs: valid.timestampMs,
      viewportSequence: valid.viewportSequence,
      keyframe: valid.keyframe,
      width: valid.width,
      height: valid.height,
      chunkIndex,
      chunkCount,
      byteOffset,
      totalBytes,
      bytes: encodeRelayBase64(bytes),
      ...(chunkIndex === 0 && valid.page ? { page: valid.page } : {}),
    })
  }
  return chunks
}

function uint64String(value: unknown, path: string): string {
  const text = stringValue(value, path, 1, 64)
  if (!uint64Pattern.test(text)) fail(path, 'expected canonical uint64 string')
  return text
}

export function decodeDevStreamRelayVideoChunk(value: unknown): DevStreamVideoRelayChunk {
  const item = record(value, 'video relay chunk')
  exactKeys(
    item,
    [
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
    ],
    ['page'],
    'video relay chunk'
  )
  if (item.type !== 'video_chunk') fail('video relay chunk.type', 'expected video_chunk')
  integerValue(item.generation, 'video relay chunk.generation', 0)
  uint64String(item.sequence, 'video relay chunk.sequence')
  integerValue(item.timestampMs, 'video relay chunk.timestampMs', 0)
  integerValue(item.viewportSequence, 'video relay chunk.viewportSequence', 0)
  if (typeof item.keyframe !== 'boolean') fail('video relay chunk.keyframe', 'expected boolean')
  integerValue(item.width, 'video relay chunk.width', 1, BROWSER_VIDEO_DIMENSION_MAX)
  integerValue(item.height, 'video relay chunk.height', 1, BROWSER_VIDEO_DIMENSION_MAX)
  const totalBytes = integerValue(
    item.totalBytes,
    'video relay chunk.totalBytes',
    1,
    BROWSER_VIDEO_FRAME_BYTES_MAX
  )
  const chunkCount = integerValue(
    item.chunkCount,
    'video relay chunk.chunkCount',
    1,
    BROWSER_VIDEO_RELAY_CHUNKS_MAX
  )
  const expectedCount = Math.ceil(totalBytes / BROWSER_VIDEO_RELAY_CHUNK_BYTES_MAX)
  if (chunkCount !== expectedCount) fail('video relay chunk.chunkCount', 'does not match length')
  const chunkIndex = integerValue(
    item.chunkIndex,
    'video relay chunk.chunkIndex',
    0,
    chunkCount - 1
  )
  if (item.page !== undefined) {
    if (chunkIndex !== 0) fail('video relay chunk.page', 'only the first chunk carries page state')
    decodeBrowserVideoPage(item.page, 'video relay chunk.page')
  }
  const expectedOffset = chunkIndex * BROWSER_VIDEO_RELAY_CHUNK_BYTES_MAX
  const byteOffset = integerValue(
    item.byteOffset,
    'video relay chunk.byteOffset',
    0,
    totalBytes - 1
  )
  if (byteOffset !== expectedOffset) fail('video relay chunk.byteOffset', 'unexpected offset')
  const expectedChunkBytes = Math.min(BROWSER_VIDEO_RELAY_CHUNK_BYTES_MAX, totalBytes - byteOffset)
  if (
    relayBase64ByteLength(
      item.bytes,
      BROWSER_VIDEO_RELAY_CHUNK_BYTES_MAX,
      'video relay chunk.bytes'
    ) !== expectedChunkBytes
  )
    fail('video relay chunk.bytes', 'length does not match chunk offset')
  return value as DevStreamVideoRelayChunk
}

/**
 * Enforces the serialized bound used by both authenticated relay legs and returns the JSON text it
 * measured, so a publisher sends those bytes instead of serializing the envelope again.
 */
export function assertDevStreamRelayEnvelope(value: unknown): string {
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(value)
  } catch {
    fail('relay envelope', 'could not be serialized')
  }
  if (typeof serialized !== 'string') fail('relay envelope', 'could not be serialized')
  if (utf8ByteLength(serialized) > DEV_STREAM_RELAY_ENVELOPE_BYTES_MAX)
    fail('relay envelope', 'exceeds 128 KiB')
  return serialized
}

/** UTF-8 length of a string without encoding it (a lone surrogate counts as U+FFFD, 3 bytes). */
function utf8ByteLength(text: string): number {
  // Relay envelopes are base64 and ids: almost always ASCII, where the length is the byte count.
  if (!/[\u0080-\uffff]/.test(text)) return text.length
  let bytes = text.length
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x80) continue
    if (code < 0x800) bytes += 1
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 2
        index += 1
      } else bytes += 2
    } else bytes += 2
  }
  return bytes
}
