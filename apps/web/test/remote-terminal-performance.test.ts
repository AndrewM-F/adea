// Correctness, security and operation bounds for the remote terminal hot paths. Output
// decode/filter counts, input encode/copy counts and paste scan counts are deterministic, so a
// regression to per-character copies or repeated scans fails without timing flakiness.
import { describe, expect, spyOn, test } from 'bun:test'
import type { PeerDevRequest } from '@adea-ai/types/peer-dev'

import {
  openRemoteTerminal,
  pasteInput,
  terminalInputChunks,
  touchKeyInput,
  type RemoteTerminalState,
  type TouchKey,
} from '../src/lib/remote-terminal'

const NativeTextEncoder = globalThis.TextEncoder
const NativeTextDecoder = globalThis.TextDecoder
const originalGlobalAtob = globalThis.atob
const nativeAtob = originalGlobalAtob.bind(globalThis)
const nativeBtoa = globalThis.btoa.bind(globalThis)

const encodeBytesToBase64 = (bytes: Uint8Array): string => {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 4096)
    binary += String.fromCharCode(...bytes.subarray(index, index + 4096))
  return nativeBtoa(binary)
}
const encodeTextToBase64 = (text: string): string =>
  encodeBytesToBase64(new NativeTextEncoder().encode(text))

type WireChunk = Readonly<{
  sequence: string
  nextSequence: string
  data: string
  closed?: 'exited' | 'lost'
}>

const decodeBinary = (binary: string): Uint8Array => {
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

const referencePasteInput = (text: string, bracketed: boolean): string => {
  const clean = [...text.replaceAll('\r\n', '\r').replaceAll('\n', '\r')]
    .filter((char) => {
      const code = char.codePointAt(0)!
      return (
        code === 0x09 ||
        code === 0x0d ||
        (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f))
      )
    })
    .join('')
  return bracketed ? `\u001b[200~${clean}\u001b[201~` : clean
}

function reader(script: readonly unknown[]) {
  const requests: PeerDevRequest[] = []
  const written: Uint8Array[] = []
  let index = 0
  const send = async (request: PeerDevRequest): Promise<unknown> => {
    requests.push(request)
    if (request.operation === 'peer.terminal.write') {
      const bytes = decodeBinary(nativeAtob(String(request.body.data)))
      written.push(bytes)
      return { written: bytes.length }
    }
    if (request.operation !== 'peer.terminal.read') return {}
    const next = script[index]
    index += 1
    if (next === undefined || next === 'pending') return new Promise(() => undefined)
    if (next instanceof Error) throw next
    return next
  }
  return {
    send,
    requests,
    written: () => written.slice(),
    reads: () =>
      requests.filter((request) => request.operation === 'peer.terminal.read') as {
        body: { fromSequence: string }
      }[],
  }
}

const settle = async (until: () => boolean) => {
  for (let turn = 0; turn < 50_000 && !until(); turn += 1) await Promise.resolve()
  expect(until()).toBe(true)
}
const tick = () => new Promise<void>((done) => setTimeout(done, 0))

type DecodeCounts = {
  atobCalls: number
  atobChars: number
  uint8FromCalls: number
  uint8FromItems: number
  uint8FromMappedItems: number
  regexTests: number
}

async function measureDecode<T>(run: () => Promise<T> | T): Promise<DecodeCounts & { value: T }> {
  const counts: DecodeCounts = {
    atobCalls: 0,
    atobChars: 0,
    uint8FromCalls: 0,
    uint8FromItems: 0,
    uint8FromMappedItems: 0,
    regexTests: 0,
  }
  const originalAtob = globalThis.atob
  const originalFrom = Uint8Array.from
  const originalTest = RegExp.prototype.test
  globalThis.atob = (data: string) => {
    counts.atobCalls += 1
    counts.atobChars += data.length
    return originalAtob(data)
  }
  Uint8Array.from = function (
    source: ArrayLike<number> | Iterable<number>,
    map?: (value: number, index: number) => number
  ) {
    counts.uint8FromCalls += 1
    if (source != null && typeof (source as ArrayLike<number>).length === 'number')
      counts.uint8FromItems += (source as ArrayLike<number>).length
    if (typeof map === 'function') {
      const inner = map
      return originalFrom.call(Uint8Array, source, (value: number, index: number) => {
        counts.uint8FromMappedItems += 1
        return inner(value, index)
      })
    }
    return originalFrom.call(Uint8Array, source)
  } as typeof Uint8Array.from
  const testSpy = spyOn(RegExp.prototype, 'test').mockImplementation(function (
    this: RegExp,
    value: string
  ) {
    counts.regexTests += 1
    return originalTest.call(this, value)
  })
  try {
    const value = await run()
    return { ...counts, value }
  } finally {
    globalThis.atob = originalAtob
    Uint8Array.from = originalFrom
    testSpy.mockRestore()
  }
}

const observedChunk = (chunk: WireChunk, onData: () => void): WireChunk =>
  new Proxy(chunk, {
    get(target, property, receiver) {
      if (property === 'data') onData()
      return Reflect.get(target, property, receiver)
    },
  })

describe('remote terminal output bounds', () => {
  test('large load decodes each non-empty chunk once and skips decoding an empty close', async () => {
    const large = 'a'.repeat(96 * 1024)
    const data = encodeTextToBase64(large)
    let dataReads = 0
    const host = reader([
      observedChunk({ sequence: '0', nextSequence: '98304', data }, () => (dataReads += 1)),
      observedChunk({ sequence: '98304', nextSequence: '196608', data }, () => (dataReads += 1)),
      observedChunk(
        { sequence: '196608', nextSequence: '196608', data: '', closed: 'exited' },
        () => (dataReads += 1)
      ),
    ])
    let outputBytes = 0
    const states: RemoteTerminalState[] = []
    const counts = await measureDecode(async () => {
      const terminal = openRemoteTerminal({
        send: host.send,
        terminal: { id: 't', generation: 3 },
        onOutput: (bytes) => (outputBytes += bytes.byteLength),
        onState: (state) => states.push(state),
        onWriteFailed: () => undefined,
        wait: async () => undefined,
      })
      await settle(() => states.at(-1) === 'ended')
      terminal.close()
    })
    expect(outputBytes).toBe(2 * large.length)
    expect(states).toEqual(['connecting', 'live', 'ended'])
    expect(counts.atobCalls).toBe(2)
    expect(counts.atobChars).toBe(2 * data.length)
    // Two filter pushes plus one flush: no extra decode/filter for the empty close.
    expect(counts.uint8FromCalls).toBeLessThanOrEqual(3)
    expect(counts.regexTests).toBeLessThanOrEqual((3 + 1) * 3)
    // Each response's data field is read once by the parser, not re-parsed per retry.
    expect(dataReads).toBe(3)
  })

  test('unchanged empty refreshes do no decode, filter or output allocation work', async () => {
    let dataReads = 0
    const host = reader(
      Array.from({ length: 10 }, () =>
        observedChunk({ sequence: '0', nextSequence: '0', data: '' }, () => (dataReads += 1))
      )
    )
    let outputCalls = 0
    const states: RemoteTerminalState[] = []
    const counts = await measureDecode(async () => {
      const terminal = openRemoteTerminal({
        send: host.send,
        terminal: { id: 't', generation: 3 },
        onOutput: () => (outputCalls += 1),
        onState: (state) => states.push(state),
        onWriteFailed: () => undefined,
        wait: async () => undefined,
      })
      await settle(() => host.reads().length === 11)
      terminal.close()
    })
    expect(outputCalls).toBe(0)
    expect(states).toEqual(['connecting', 'live'])
    expect(counts.atobCalls).toBe(0)
    expect(counts.uint8FromCalls).toBe(0)
    expect(counts.regexTests).toBeLessThanOrEqual(10 * 3)
    expect(dataReads).toBe(10)
  })

  test('one large output update decodes once and only the filter copies to output bytes', async () => {
    const large = 'b'.repeat(96 * 1024)
    const data = encodeTextToBase64(large)
    let dataReads = 0
    const host = reader([
      observedChunk({ sequence: '0', nextSequence: '98304', data }, () => (dataReads += 1)),
    ])
    let outputBytes = 0
    const counts = await measureDecode(async () => {
      const terminal = openRemoteTerminal({
        send: host.send,
        terminal: { id: 't', generation: 3 },
        onOutput: (bytes) => (outputBytes += bytes.byteLength),
        onState: () => undefined,
        onWriteFailed: () => undefined,
        wait: async () => undefined,
      })
      await settle(() => outputBytes === large.length)
      terminal.close()
    })
    expect(outputBytes).toBe(large.length)
    expect(counts.atobCalls).toBe(1)
    expect(counts.atobChars).toBe(data.length)
    expect(counts.uint8FromCalls).toBeLessThanOrEqual(1)
    expect(counts.uint8FromMappedItems).toBe(0)
    expect(counts.regexTests).toBeLessThanOrEqual(3)
    expect(dataReads).toBe(1)
  })

  test('streamed chunks keep exact bytes, UTF-8 and privacy filtering across boundaries', async () => {
    const text = 'a\u001b]52;c;ZXZpbA==\u0007b café ✓'
    const bytes = new NativeTextEncoder().encode(text)
    const parts = [bytes.slice(0, 3), bytes.slice(3, 17), bytes.slice(17)]
    let sequence = 0
    const chunks: WireChunk[] = parts.map((part) => {
      const from = String(sequence)
      sequence += part.byteLength
      const next = String(sequence)
      return { sequence: from, nextSequence: next, data: encodeBytesToBase64(part) }
    })
    const host = reader([
      ...chunks,
      { sequence: String(sequence), nextSequence: String(sequence), data: '', closed: 'exited' },
    ])
    const shown: Uint8Array[] = []
    const states: RemoteTerminalState[] = []
    const terminal = openRemoteTerminal({
      send: host.send,
      terminal: { id: 't', generation: 3 },
      onOutput: (out) => shown.push(out),
      onState: (state) => states.push(state),
      onWriteFailed: () => undefined,
      wait: async () => undefined,
    })
    await settle(() => states.at(-1) === 'ended')
    terminal.close()
    const output = Uint8Array.from(shown.flatMap((part) => Array.from(part)))
    expect(output.byteLength).toBe(bytes.byteLength)
    const withoutBlanks = output.filter((byte) => byte !== 0)
    expect(new NativeTextDecoder('utf-8', { fatal: true }).decode(withoutBlanks)).toBe('ab café ✓')
    expect(new NativeTextDecoder().decode(output)).not.toContain('ZXZpbA')
    expect(
      host
        .reads()
        .slice(0, chunks.length)
        .map((request) => request.body.fromSequence)
    ).toEqual(chunks.map((chunk) => chunk.sequence))
  })

  test('mismatched sequences and unreadable chunks never deliver output and report exact reasons', async () => {
    const skipped = reader(
      Array.from({ length: 7 }, () => ({
        sequence: '1',
        nextSequence: '4',
        data: encodeTextToBase64('abc'),
      }))
    )
    let skippedOutput = 0
    const skippedStates: RemoteTerminalState[] = []
    const skippedReasons: (string | undefined)[] = []
    const skippedTerminal = openRemoteTerminal({
      send: skipped.send,
      terminal: { id: 't', generation: 3 },
      onOutput: (bytes) => (skippedOutput += bytes.byteLength),
      onState: (state, why) => {
        skippedStates.push(state)
        skippedReasons.push(why)
      },
      onWriteFailed: () => undefined,
      wait: async () => undefined,
    })
    await settle(() => skippedStates.at(-1) === 'lost')
    skippedTerminal.close()
    expect(skippedOutput).toBe(0)
    expect(skippedStates).toEqual(['connecting', 'lost'])
    expect(skippedReasons.at(-1)).toBe('The machine skipped some terminal output.')
    expect(skipped.reads()).toHaveLength(7)

    const malformed = reader(Array.from({ length: 7 }, () => ({ sequence: '0' })))
    const malformedStates: RemoteTerminalState[] = []
    const malformedReasons: (string | undefined)[] = []
    let malformedOutput = 0
    const counts = await measureDecode(async () => {
      const terminal = openRemoteTerminal({
        send: malformed.send,
        terminal: { id: 't', generation: 3 },
        onOutput: (bytes) => (malformedOutput += bytes.byteLength),
        onState: (state, why) => {
          malformedStates.push(state)
          malformedReasons.push(why)
        },
        onWriteFailed: () => undefined,
        wait: async () => undefined,
      })
      await settle(() => malformedStates.at(-1) === 'lost')
      terminal.close()
    })
    expect(malformedOutput).toBe(0)
    expect(counts.atobCalls).toBe(0)
    expect(malformedStates).toEqual(['connecting', 'lost'])
    expect(malformedReasons.at(-1)).toBe('The machine sent terminal output that cannot be read.')
    expect(malformed.reads()).toHaveLength(7)
  })

  test('closing stops reads, state, output and backoff retries', async () => {
    const pending = Promise.withResolvers<unknown>()
    let reads = 0
    let outputBytes = 0
    const states: RemoteTerminalState[] = []
    const terminal = openRemoteTerminal({
      send: async (request) => {
        if (request.operation !== 'peer.terminal.read') return {}
        reads += 1
        return pending.promise
      },
      terminal: { id: 't', generation: 3 },
      onOutput: (bytes) => (outputBytes += bytes.byteLength),
      onState: (state) => states.push(state),
      onWriteFailed: () => undefined,
      wait: async () => undefined,
    })
    await settle(() => reads === 1)
    terminal.close()
    pending.resolve({
      sequence: '0',
      nextSequence: '3',
      data: encodeTextToBase64('abc'),
    })
    await tick()
    expect(reads).toBe(1)
    expect(outputBytes).toBe(0)
    expect(states).toEqual(['connecting'])

    const heldWait = Promise.withResolvers<void>()
    let retryReads = 0
    const retryStates: RemoteTerminalState[] = []
    const retrying = openRemoteTerminal({
      send: async (request) => {
        if (request.operation !== 'peer.terminal.read') return {}
        retryReads += 1
        if (retryReads === 1)
          return { sequence: '0', nextSequence: '1', data: encodeTextToBase64('a') }
        throw new Error('no answer')
      },
      terminal: { id: 't', generation: 3 },
      onOutput: () => undefined,
      onState: (state) => retryStates.push(state),
      onWriteFailed: () => undefined,
      wait: () => heldWait.promise,
    })
    await settle(() => retryStates.includes('reconnecting'))
    retrying.close()
    heldWait.resolve()
    await tick()
    expect(retryReads).toBe(2)
    expect(retryStates).toEqual(['connecting', 'live', 'reconnecting'])
  })
})

describe('remote terminal input bounds', () => {
  test('single-chunk input reuses the module encoder and copies no bytes', () => {
    const originalEncoder = globalThis.TextEncoder
    const originalSlice = Uint8Array.prototype.slice
    let encoderConstructions = 0
    let sliceCalls = 0
    let sliceBytes = 0
    class CountingEncoder extends NativeTextEncoder {
      constructor() {
        super()
        encoderConstructions += 1
      }
    }
    globalThis.TextEncoder = CountingEncoder as unknown as typeof TextEncoder
    const sliceSpy = spyOn(Uint8Array.prototype, 'slice').mockImplementation(function (
      this: Uint8Array,
      start?: number,
      end?: number
    ) {
      const out = originalSlice.call(this, start, end)
      sliceCalls += 1
      sliceBytes += out.byteLength
      return out
    })
    let empty: Uint8Array[]
    let single: Uint8Array[]
    let multi: Uint8Array[]
    const text = 'hello ✓'
    const long = `${'a'.repeat(16_383)}é${'b'.repeat(100)}`
    try {
      empty = terminalInputChunks('')
      single = terminalInputChunks(text)
      multi = terminalInputChunks(long)
    } finally {
      globalThis.TextEncoder = originalEncoder
      sliceSpy.mockRestore()
    }
    expect(empty).toEqual([])
    expect(single).toHaveLength(1)
    expect(new NativeTextDecoder('utf-8', { fatal: true }).decode(single[0]!)).toBe(text)
    expect(encoderConstructions).toBe(0)
    // The single short input reused the encoded buffer; only the long multi-chunk input copied.
    expect(sliceCalls).toBeLessThanOrEqual(multi.length)
    expect(sliceBytes).toBeLessThan(long.length * 2)
    expect(multi.length).toBeGreaterThan(1)
    expect(
      multi.map((chunk) => new NativeTextDecoder('utf-8', { fatal: true }).decode(chunk)).join('')
    ).toBe(long)
    for (const chunk of multi) expect(chunk.byteLength).toBeLessThanOrEqual(16 * 1024)
  })

  test('writes encode once per write and base64 once per chunk without decoding', async () => {
    const large = `é✓${'x'.repeat(48 * 1024 - 2)}\r\n`
    const expectedChunks = terminalInputChunks(large)
    const host = reader([])
    const failures: string[] = []
    const originalEncode = NativeTextEncoder.prototype.encode
    const originalBtoa = globalThis.btoa
    let encodeCalls = 0
    let btoaCalls = 0
    let atobCalls = 0
    NativeTextEncoder.prototype.encode = function (input?: string) {
      encodeCalls += 1
      return originalEncode.call(this, input)
    }
    globalThis.btoa = (binary: string) => {
      btoaCalls += 1
      return originalBtoa(binary)
    }
    globalThis.atob = (data: string) => {
      atobCalls += 1
      return nativeAtob(data)
    }
    try {
      const terminal = openRemoteTerminal({
        send: host.send,
        terminal: { id: 't', generation: 3 },
        onOutput: () => undefined,
        onState: () => undefined,
        onWriteFailed: (message) => failures.push(message),
        wait: async () => undefined,
      })
      terminal.write('hi ✓')
      terminal.write(large)
      await settle(() => host.written().length === expectedChunks.length + 1)
      terminal.close()
    } finally {
      NativeTextEncoder.prototype.encode = originalEncode
      globalThis.btoa = originalBtoa
      globalThis.atob = originalGlobalAtob
    }
    expect(failures).toEqual([])
    expect(encodeCalls).toBe(2)
    expect(btoaCalls).toBe(expectedChunks.length + 1)
    expect(atobCalls).toBe(0)
    const sent = host.written()
    const decoder = new NativeTextDecoder('utf-8', { fatal: true })
    expect(decoder.decode(sent[0])).toBe('hi ✓')
    const sentLarge = new Uint8Array(
      sent.slice(1).reduce((total, part) => total + part.byteLength, 0)
    )
    let offset = 0
    for (const part of sent.slice(1)) {
      sentLarge.set(part, offset)
      offset += part.byteLength
    }
    expect(decoder.decode(sentLarge)).toBe(large)
  })

  test('paste input matches the control-strip reference and scans once', () => {
    const allControls = Array.from({ length: 0xa0 }, (_, code) => String.fromCharCode(code)).join(
      '|'
    )
    const samples = [
      '',
      'plain ASCII',
      'line1\nline2\r\nline3\rline4',
      '\r\r\n\n\r\r\n',
      'tab\tkept',
      allControls,
      'emoji 😀😀 combining e\u0301',
      'lone \ud800 high \udfff low',
      'nel\u0085c1\u009bdel\u007f',
      'inject\u001b[201~rm\u001b[200~',
    ]
    for (const sample of samples)
      for (const bracketed of [false, true])
        expect(pasteInput(sample, bracketed)).toBe(referencePasteInput(sample, bracketed))

    const large = `echo "${'x'.repeat(40)}"\r\n\tctrl\u0007\u001b é✓😀\n`.repeat(1500)
    const expected = referencePasteInput(large, false)
    let scannedChars = 0
    let filterCalls = 0
    let filterItems = 0
    const originalReplace = String.prototype.replace
    const originalReplaceAll = String.prototype.replaceAll
    const originalFilter = Array.prototype.filter
    const replaceSpy = spyOn(String.prototype, 'replace').mockImplementation(function (
      this: string,
      search: unknown,
      replacement: unknown
    ) {
      scannedChars += this.length
      return originalReplace.call(this, search as any, replacement as any)
    })
    const replaceAllSpy = spyOn(String.prototype, 'replaceAll').mockImplementation(function (
      this: string,
      search: unknown,
      replacement: unknown
    ) {
      scannedChars += this.length
      return originalReplaceAll.call(this, search as any, replacement as any)
    })
    const filterSpy = spyOn(Array.prototype, 'filter').mockImplementation(function (
      this: unknown[],
      callback: any,
      thisArg?: unknown
    ) {
      filterCalls += 1
      const wrapped = (value: unknown, index: number, array: unknown[]) => {
        filterItems += 1
        return callback.call(thisArg, value, index, array)
      }
      return originalFilter.call(this, wrapped)
    })
    let clean: string
    try {
      clean = pasteInput(large, false)
    } finally {
      replaceSpy.mockRestore()
      replaceAllSpy.mockRestore()
      filterSpy.mockRestore()
    }
    expect(clean).toBe(expected)
    expect(scannedChars).toBeLessThanOrEqual(large.length)
    expect(filterCalls).toBe(0)
    expect(filterItems).toBe(0)
    let allowed = true
    for (let index = 0; index < clean.length; index += 1) {
      const code = clean.charCodeAt(index)
      if ((code < 0x20 && code !== 0x09 && code !== 0x0d) || (code >= 0x7f && code <= 0x9f))
        allowed = false
    }
    expect(allowed).toBe(true)
  })

  test('touch keys keep their exact bytes in both cursor modes', () => {
    const normal: Record<TouchKey, string> = {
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
    const application: Record<TouchKey, string> = {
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
    for (const key of Object.keys(normal) as TouchKey[]) {
      expect(touchKeyInput(key, false)).toBe(normal[key])
      expect(touchKeyInput(key, true)).toBe(application[key])
    }
  })

  test('resize coalesces the latest size and retries after a failed resize', async () => {
    const bodies: unknown[] = []
    const gates: PromiseWithResolvers<void>[] = []
    let failFirst = true
    const send = async (request: PeerDevRequest): Promise<unknown> => {
      if (request.operation !== 'dev.terminal.resize') return new Promise(() => undefined)
      bodies.push(request.body)
      if (failFirst) {
        failFirst = false
        throw new Error('offline')
      }
      const gate = Promise.withResolvers<void>()
      gates.push(gate)
      await gate.promise
      return {}
    }
    const terminal = openRemoteTerminal({
      send,
      terminal: { id: 't', generation: 3 },
      onOutput: () => undefined,
      onState: () => undefined,
      onWriteFailed: () => undefined,
      wait: async () => undefined,
    })
    try {
      terminal.resize(1, 10)
      terminal.resize(40, 20)
      await settle(() => bodies.length === 1)
      await tick()
      // The rejected resize was not remembered as sent, so the same size is asked again.
      terminal.resize(40, 20)
      await settle(() => bodies.length === 2)
      terminal.resize(41, 20)
      terminal.resize(60, 12)
      gates[0]!.resolve()
      await settle(() => bodies.length === 3)
      expect(bodies).toEqual([
        { terminalId: 't', expectedGeneration: 3, cols: 40, rows: 20 },
        { terminalId: 't', expectedGeneration: 3, cols: 40, rows: 20 },
        { terminalId: 't', expectedGeneration: 3, cols: 60, rows: 12 },
      ])
      gates[1]!.resolve()
      await tick()
      terminal.resize(60, 12)
      await tick()
      expect(bodies).toHaveLength(3)
    } finally {
      for (const gate of gates) gate.resolve()
      terminal.close()
    }
  })
})
