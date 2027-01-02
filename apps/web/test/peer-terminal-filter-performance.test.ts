// Correctness and deterministic operation bounds for the peer terminal output filter hot path.
// The counts depend only on executed operations, not on timing, so a return to per-byte JS
// arrays, string digit parsing, Set lookups or regex scans fails without timing flakiness.
import { describe, expect, spyOn, test } from 'bun:test'

import { createPeerOutputFilter } from '../src/lib/peer-terminal-filter'

const encoder = new TextEncoder()
const CHUNK_BYTES = 96 * 1024

const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => {
  let length = 0
  for (const part of parts) length += part.length
  const out = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const repeatToBytes = (unit: string): Uint8Array => {
  const unitBytes = encoder.encode(unit)
  const count = Math.ceil(CHUNK_BYTES / unitBytes.length) + 4
  const joined = new Uint8Array(count * unitBytes.length)
  for (let index = 0; index < count; index += 1) joined.set(unitBytes, index * unitBytes.length)
  return joined.slice(0, CHUNK_BYTES)
}

const indexOfBytes = (haystack: Uint8Array, needle: Uint8Array, from = 0): number => {
  outer: for (let index = from; index <= haystack.length - needle.length; index += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[index + offset] !== needle[offset]) continue outer
    }
    return index
  }
  return -1
}

const asciiLine =
  '12:34:56 build worker 0042: compiling src/modules/module-0042.ts ... ok (12 ms)\n'
const ansiLine =
  '\x1b[32mok\x1b[0m test/app-0042.test.ts \x1b[90m(12 ms)\x1b[0m\x1b[2K\r\x1b[1;34m→\x1b[0m progress 42%\n'
const oscUnit = [
  '\x1b]0;dev-shell — build\x07',
  'compile line with color \x1b[33mwarning\x1b[0m\n',
  '\x1b]52;c;CLIPBOARD-SECRET-ZXZpbA==\x07',
  '\x1b]8;;https://evil.example/private-path\x07link text\x1b]8;;\x07',
  '\x1b]7;file:///etc/passwd\x07',
  '\x1b]9;OSC-NOTIFICATION-SECRET\x07',
  '\x1b]777;notify;OSC777-SECRET;body\x07',
  '\x1b]1337;File=OSC1337-SECRET\x07',
  '\x1b]133;A\x07prompt$ \x1b]4;1;rgb:ff/00/00\x07',
  '\x1b]10;?\x07\x1b]11;?\x07\x1b]12;?\x07',
  '\x1b]104\x07\x1b]110\x07\x1b]111\x07\x1b]112\x07',
  '\u009d52;c;C1-CLIPBOARD-SECRET\u009c',
  'plain line between sequences\n',
].join('')
const controlUnit = [
  '\x1bPtmux;\x1b\x1b]52;c;TMUX-CLIPBOARD-SECRET\x07\x1b\\',
  '\x1b_Gf=1;APC-PRIVATE-PAYLOAD\x1b\\',
  '\x1b^PM-PRIVATE-PAYLOAD\x1b\\',
  '\x1bXSOS-PRIVATE-PAYLOAD\x1b\\',
  '\u0090DCS-PRIVATE-PAYLOAD\u009c',
  '\u009fC1-APC-PRIVATE-PAYLOAD\u009c',
  'bell\x07\x1b]52;c;CAN-SECRET\x18still dropped\x1a',
  'c1 text \u00a0 \u00a9 \u009b1;2m\n',
  'normal text after controls\n',
].join('')
const utf8Unit =
  'café ✓ 日本語 🙂 © \u00a0 — “quoted” \x1b[36m\x1b[0m \x1b]52;c;UTF8-CLIPBOARD-SECRET\x07\n'

const asciiChunk = repeatToBytes(asciiLine)
const ansiChunk = repeatToBytes(ansiLine)
const oscChunk = repeatToBytes(oscUnit)
const controlChunk = repeatToBytes(controlUnit)

/** Splits a repeated UTF-8 stream on continuation bytes so runs cross chunk boundaries. */
const splitUtf8Chunks = (): Uint8Array[] => {
  const unitBytes = encoder.encode(utf8Unit)
  const pieces = 4
  const total = pieces * CHUNK_BYTES
  const stream = new Uint8Array(total)
  for (let offset = 0; offset < total; offset += unitBytes.length) {
    stream.set(unitBytes.subarray(0, Math.min(unitBytes.length, total - offset)), offset)
  }
  const chunks: Uint8Array[] = []
  let start = 0
  for (let piece = 1; piece < pieces; piece += 1) {
    let cut = piece * CHUNK_BYTES
    while (cut < total && (stream[cut]! & 0xc0) !== 0x80) cut += 1
    chunks.push(stream.slice(start, cut))
    start = cut
  }
  chunks.push(stream.slice(start))
  return chunks
}

const utf8Chunks = splitUtf8Chunks()

// Split one OSC across two chunks, inside its code digits and before the terminator.
const oscMarker = encoder.encode('\x1b]52;c;')
const oscMarkerAt = indexOfBytes(oscChunk, oscMarker)
const splitOscChunks = [
  oscChunk.slice(0, oscMarkerAt + 4),
  oscChunk.slice(oscMarkerAt + 4),
] as const

const appendChunks = [
  asciiChunk,
  ansiChunk,
  ...splitOscChunks,
  controlChunk,
  ...utf8Chunks,
] as const
const updateChunks = [ansiChunk, oscChunk, controlChunk] as const
const resetChunk = concatBytes([asciiChunk, encoder.encode('\x1b]52')])

const SECRET_MARKERS = [
  'CLIPBOARD-SECRET',
  'ZXZpbA',
  'evil.example',
  'file:///etc/passwd',
  'OSC-NOTIFICATION-SECRET',
  'OSC777-SECRET',
  'OSC1337-SECRET',
  'C1-CLIPBOARD-SECRET',
  'TMUX-CLIPBOARD-SECRET',
  'APC-PRIVATE-PAYLOAD',
  'PM-PRIVATE-PAYLOAD',
  'SOS-PRIVATE-PAYLOAD',
  'DCS-PRIVATE-PAYLOAD',
  'C1-APC-PRIVATE-PAYLOAD',
  'CAN-SECRET',
  'UTF8-CLIPBOARD-SECRET',
]

type OperationCounts = {
  arrayPushCalls: number
  arrayPushItems: number
  uint8Allocations: number
  uint8AllocatedBytes: number
  uint8FromCalls: number
  uint8FromItems: number
  uint8SliceCalls: number
  uint8SliceBytes: number
  uint8SubarrayCalls: number
  uint8SetCalls: number
  uint8SetBytes: number
  uint8IndexOfCalls: number
  stringFromCharCodeCalls: number
  regexCalls: number
  setHasCalls: number
}

const NativeUint8Array = globalThis.Uint8Array
const nativeFrom = NativeUint8Array.from
const nativePush = Array.prototype.push
const nativeSet = NativeUint8Array.prototype.set
const nativeSlice = NativeUint8Array.prototype.slice
const nativeSubarray = NativeUint8Array.prototype.subarray
const nativeIndexOf = NativeUint8Array.prototype.indexOf
const nativeFromCharCode = String.fromCharCode
const nativeRegexTest = RegExp.prototype.test
const nativeRegexExec = RegExp.prototype.exec
const nativeSetHas = Set.prototype.has

function measureOperations<T>(run: () => T): { value: T; counts: OperationCounts } {
  const counts: OperationCounts = {
    arrayPushCalls: 0,
    arrayPushItems: 0,
    uint8Allocations: 0,
    uint8AllocatedBytes: 0,
    uint8FromCalls: 0,
    uint8FromItems: 0,
    uint8SliceCalls: 0,
    uint8SliceBytes: 0,
    uint8SubarrayCalls: 0,
    uint8SetCalls: 0,
    uint8SetBytes: 0,
    uint8IndexOfCalls: 0,
    stringFromCharCodeCalls: 0,
    regexCalls: 0,
    setHasCalls: 0,
  }

  const originalUint8Array = globalThis.Uint8Array
  globalThis.Uint8Array = new Proxy(NativeUint8Array, {
    construct(target, args) {
      counts.uint8Allocations += 1
      const first = args[0] as unknown
      if (typeof first === 'number') counts.uint8AllocatedBytes += first
      else if (first && typeof first === 'object') {
        counts.uint8AllocatedBytes +=
          'byteLength' in first
            ? (first as ArrayBufferView).byteLength
            : ((first as ArrayLike<number>).length ?? 0)
      }
      return Reflect.construct(target, args, target)
    },
  }) as unknown as Uint8ArrayConstructor

  const spies = [
    spyOn(NativeUint8Array, 'from').mockImplementation(function (source: any, map?: any) {
      counts.uint8FromCalls += 1
      if (source != null && typeof source.length === 'number')
        counts.uint8FromItems += source.length as number
      return map
        ? nativeFrom.call(NativeUint8Array, source, map)
        : nativeFrom.call(NativeUint8Array, source)
    }),
    spyOn(NativeUint8Array.prototype, 'set').mockImplementation(function (
      this: Uint8Array,
      source: any,
      offset?: number
    ) {
      counts.uint8SetCalls += 1
      counts.uint8SetBytes += source?.length ?? 0
      return nativeSet.call(this, source, offset as never)
    }),
    spyOn(NativeUint8Array.prototype, 'slice').mockImplementation(function (
      this: Uint8Array,
      start?: number,
      end?: number
    ) {
      counts.uint8SliceCalls += 1
      const result = nativeSlice.call(this, start, end)
      counts.uint8SliceBytes += result.length
      return result
    }),
    spyOn(NativeUint8Array.prototype, 'subarray').mockImplementation(function (
      this: Uint8Array,
      start?: number,
      end?: number
    ) {
      counts.uint8SubarrayCalls += 1
      return nativeSubarray.call(this, start, end)
    }),
    spyOn(NativeUint8Array.prototype, 'indexOf').mockImplementation(function (
      this: Uint8Array,
      search: any,
      from?: number
    ) {
      counts.uint8IndexOfCalls += 1
      return nativeIndexOf.call(this, search, from)
    }),
    spyOn(Array.prototype, 'push').mockImplementation(function (
      this: unknown[],
      ...items: unknown[]
    ) {
      counts.arrayPushCalls += 1
      counts.arrayPushItems += items.length
      return nativePush.apply(this, items)
    }),
    spyOn(String, 'fromCharCode').mockImplementation(function (...codes: number[]) {
      counts.stringFromCharCodeCalls += 1
      return nativeFromCharCode(...codes)
    }),
    spyOn(RegExp.prototype, 'test').mockImplementation(function (this: RegExp, value: string) {
      counts.regexCalls += 1
      return nativeRegexTest.call(this, value)
    }),
    spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, value: string) {
      counts.regexCalls += 1
      return nativeRegexExec.call(this, value)
    }),
    spyOn(Set.prototype, 'has').mockImplementation(function (this: Set<unknown>, value: unknown) {
      counts.setHasCalls += 1
      return nativeSetHas.call(this, value)
    }),
  ]

  try {
    return { value: run(), counts }
  } finally {
    globalThis.Uint8Array = originalUint8Array
    for (const item of spies) item.mockRestore()
  }
}

const expectHotPathBounds = (counts: OperationCounts, inputBytes: number, pushes: number): void => {
  expect(counts.arrayPushCalls).toBe(0)
  expect(counts.arrayPushItems).toBe(0)
  expect(counts.uint8FromCalls).toBe(0)
  expect(counts.uint8FromItems).toBe(0)
  expect(counts.stringFromCharCodeCalls).toBe(0)
  expect(counts.regexCalls).toBe(0)
  expect(counts.setHasCalls).toBe(0)
  // One output buffer per push/flush (the fast path uses slice), plus the small held buffer.
  expect(counts.uint8Allocations).toBeLessThanOrEqual(pushes + 2)
  const copiedOrAllocated =
    counts.uint8AllocatedBytes +
    counts.uint8FromItems +
    counts.uint8SliceBytes +
    counts.uint8SetBytes
  expect(copiedOrAllocated).toBeLessThanOrEqual(inputBytes + 64 * (pushes + 3))
  // Native scans are limited to the unchanged fast path; no repeated full rescans per call.
  expect(counts.uint8IndexOfCalls).toBeLessThanOrEqual(2 * pushes + 2)
  // At most one returned view per push/flush; no per-byte views.
  expect(counts.uint8SubarrayCalls).toBeLessThanOrEqual(pushes + 2)
}

const expectNoSecrets = (bytes: Uint8Array): void => {
  const text = Buffer.from(bytes).toString('latin1')
  for (const marker of SECRET_MARKERS) expect(text).not.toContain(marker)
}

describe('peer terminal output filter hot path bounds', () => {
  test('unchanged large ASCII chunks take one copy and no JS array, digit or regex work', () => {
    const { counts, value } = measureOperations(() => {
      const filter = createPeerOutputFilter()
      return filter.push(asciiChunk)
    })
    expect(Buffer.compare(value, asciiChunk)).toBe(0)
    expect(value).toHaveLength(asciiChunk.length)
    expect(value.buffer).not.toBe(asciiChunk.buffer)
    expectHotPathBounds(counts, asciiChunk.length, 1)
    expect(counts.uint8SliceCalls).toBe(1)
    expect(counts.uint8SliceBytes).toBe(asciiChunk.length)
    expect(counts.uint8SetCalls).toBe(0)
  })

  test('large ANSI, OSC and control chunks are filtered with bounded work and no secrets', () => {
    const inputBytes = updateChunks.reduce((sum, chunk) => sum + chunk.length, 0)
    const { counts, value } = measureOperations(() => {
      const filter = createPeerOutputFilter()
      const outputs: Uint8Array[] = []
      for (let index = 0; index < updateChunks.length; index += 1) {
        outputs[index] = filter.push(updateChunks[index]!)
      }
      return { filter, outputs }
    })
    expectHotPathBounds(counts, inputBytes, updateChunks.length)
    const flushed = value.filter.flush()
    const outputParts = [...value.outputs, flushed]
    const output = concatBytes(outputParts)
    expect(output).toHaveLength(inputBytes)
    expectNoSecrets(output)
    const text = Buffer.from(output).toString('latin1')
    expect(text).toContain('compile line')
    expect(text).toContain('normal text after controls')
  })

  test('appending mixed chunks with split OSC and split UTF-8 matches one-shot filtering', () => {
    // The fixture really cuts both multi-byte UTF-8 and an OSC across chunk boundaries.
    expect(utf8Chunks.slice(1).some((chunk) => (chunk[0]! & 0xc0) === 0x80)).toBe(true)
    expect(oscMarkerAt).toBeGreaterThanOrEqual(0)
    const inputBytes = appendChunks.reduce((sum, chunk) => sum + chunk.length, 0)
    const { counts, value } = measureOperations(() => {
      const filter = createPeerOutputFilter()
      const outputs: Uint8Array[] = []
      for (let index = 0; index < appendChunks.length; index += 1) {
        outputs[index] = filter.push(appendChunks[index]!)
      }
      return { filter, outputs }
    })
    expectHotPathBounds(counts, inputBytes, appendChunks.length)
    const flushed = value.filter.flush()
    const splitOutput = concatBytes([...value.outputs, flushed])
    expect(splitOutput).toHaveLength(inputBytes)
    expectNoSecrets(splitOutput)

    const wholeInput = concatBytes(appendChunks)
    const whole = createPeerOutputFilter()
    const wholeOutput = concatBytes([whole.push(wholeInput), whole.flush()])
    expect(Buffer.compare(splitOutput, wholeOutput)).toBe(0)
  })

  test('reset flush blanks held bytes, resets state, and allocates only its output', () => {
    const inputBytes = resetChunk.length
    const { counts, value } = measureOperations(() => {
      const filter = createPeerOutputFilter()
      const shown = filter.push(resetChunk)
      const flushed = filter.flush()
      return { filter, shown, flushed }
    })
    expectHotPathBounds(counts, inputBytes, 1)
    expect(value.shown.length + value.flushed.length).toBe(inputBytes)
    expect(value.flushed.length).toBe(4)
    expect(value.flushed.every((byte) => byte === 0)).toBe(true)
    expect(value.filter.flush()).toHaveLength(0)
    expect(Buffer.from(value.filter.push(encoder.encode('fresh'))).toString('latin1')).toBe('fresh')
    const output = concatBytes([value.shown, value.flushed])
    expectNoSecrets(output)
  })
})
