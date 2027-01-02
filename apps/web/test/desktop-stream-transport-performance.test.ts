// Correctness, security and deterministic operation bounds for the desktop stream transport hot
// paths: canonical frames must not be serialized just to measure them, batching must stay linear,
// inbound frame validation must keep its exact envelope boundary, and disposal must not copy or
// encode frames that can no longer be delivered.
import { describe, expect, spyOn, test } from 'bun:test'

import type { DevStreamFrame, DevStreamGrant } from '@adea-ai/types/dev-runtime'
import type { DesktopShell } from '../src/lib/desktop-bridge'
import {
  createDesktopStreamTransport,
  FILE_STREAM_RELAY_EVENT,
  isTypedText,
  joinTypedText,
  type RelayFrame,
} from '../src/lib/desktop-stream-transport'

const CHANNEL = '00000000-0000-4000-8000-00000000c1a5'
const CREDENTIAL = '00000000-0000-4000-8000-00000000c2e2'
const MAX_ENVELOPE_BYTES = 128 * 1024

type InputFrame = Extract<DevStreamFrame, { type: 'input' }>
type AckFrame = Extract<DevStreamFrame, { type: 'ack' }>

function makeGrant(
  grantId: string,
  direction: 'read' | 'write',
  protocol: string,
  maxFrameBytes = 64 * 1024
): DevStreamGrant {
  return {
    schemaVersion: 1,
    grantId,
    protocol,
    channelId: CHANNEL,
    scope: {
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    },
    resource: { kind: 'workspace_root', id: 'wt-1', generation: 4 },
    direction,
    fromSequence: '0',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    maxFrameBytes,
  }
}

async function flush(turns = 16): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve()
}

function makeShell(options: { holdFrame?: boolean; holdAttach?: boolean } = {}) {
  const listeners = new Set<(message: unknown) => void>()
  const frameInvokes: { streamId: string; frame: Record<string, unknown> }[] = []
  let listenCalls = 0
  let unlistenCalls = 0
  let closeInvokes = 0
  let heldFrame: { promise: Promise<unknown>; release: () => void } | undefined
  let heldAttach: { release: () => void } | undefined

  const bridge: DesktopShell = {
    invoke: (async (command: string, args?: Record<string, unknown>) => {
      if (command === 'desktop_file_stream_open') return { status: 'granted' }
      if (command === 'desktop_file_stream_frame') {
        const frame = args?.frame as Record<string, unknown>
        frameInvokes.push({ streamId: String(args?.streamId ?? ''), frame })
        if (options.holdFrame) {
          let release!: () => void
          const promise = new Promise<unknown>((resolve) => {
            release = () => resolve({ status: 'accepted' })
          })
          heldFrame = { promise, release }
          return promise
        }
        return { status: 'accepted' }
      }
      if (command === 'desktop_file_stream_close') {
        closeInvokes += 1
        return { status: 'accepted' }
      }
      throw new Error(`unexpected command: ${command}`)
    }) as DesktopShell['invoke'],
    listen: (async (event: string, handler: (payload: unknown) => void) => {
      if (event !== FILE_STREAM_RELAY_EVENT) throw new Error(`unexpected event: ${event}`)
      listenCalls += 1
      listeners.add(handler)
      return () => {
        unlistenCalls += 1
        listeners.delete(handler)
      }
    }) as DesktopShell['listen'],
    streamAttachProof: async (request) => {
      if (options.holdAttach) {
        await new Promise<void>((resolve) => {
          heldAttach = { release: resolve }
        })
      }
      return {
        channelId: CHANNEL,
        clientCredentialId: CREDENTIAL,
        proof: `signed:${request.grantId}`,
      }
    },
  }

  return {
    bridge,
    frameInvokes,
    publish(streamId: string, frame: unknown): void {
      for (const listener of listeners) listener({ payload: { streamId, frame } })
    },
    listenerCount: () => listeners.size,
    listenCalls: () => listenCalls,
    unlistenCalls: () => unlistenCalls,
    closeInvokes: () => closeInvokes,
    get heldFrame() {
      return heldFrame
    },
    get heldAttach() {
      return heldAttach
    },
  }
}

type Counts = {
  stringifyCalls: number
  stringifyChars: number
  shiftCalls: number
  spliceCalls: number
  mapCalls: number
  reduceCalls: number
  sliceCalls: number
  sliceBytes: number
  setCalls: number
  setBytes: number
  encodeCalls: number
  encodeBytes: number
}

async function measure<T>(run: () => T | Promise<T>): Promise<{ result: T; counts: Counts }> {
  const counts: Counts = {
    stringifyCalls: 0,
    stringifyChars: 0,
    shiftCalls: 0,
    spliceCalls: 0,
    mapCalls: 0,
    reduceCalls: 0,
    sliceCalls: 0,
    sliceBytes: 0,
    setCalls: 0,
    setBytes: 0,
    encodeCalls: 0,
    encodeBytes: 0,
  }
  const originalStringify = JSON.stringify
  const originalShift = Array.prototype.shift
  const originalSplice = Array.prototype.splice
  const originalMap = Array.prototype.map
  const originalReduce = Array.prototype.reduce
  const originalSlice = Uint8Array.prototype.slice
  const originalSet = Uint8Array.prototype.set
  const proto = Uint8Array.prototype as unknown as { toBase64?: () => string }
  const originalToBase64 = proto.toBase64
  const originalBtoa = globalThis.btoa
  const nativeToBase64 = typeof originalToBase64 === 'function'
  const spies: { mockRestore(): void }[] = []

  try {
    spies.push(
      spyOn(JSON, 'stringify').mockImplementation(((value: unknown, ...rest: unknown[]) => {
        counts.stringifyCalls += 1
        const serialized = (originalStringify as (...args: unknown[]) => string | undefined).call(
          JSON,
          value,
          ...rest
        )
        if (typeof serialized === 'string') counts.stringifyChars += serialized.length
        return serialized
      }) as typeof JSON.stringify)
    )
    spies.push(
      spyOn(Array.prototype, 'shift').mockImplementation(function (this: unknown[]) {
        counts.shiftCalls += 1
        return originalShift.call(this)
      })
    )
    spies.push(
      spyOn(Array.prototype, 'splice').mockImplementation(function (
        this: unknown[],
        ...args: unknown[]
      ) {
        counts.spliceCalls += 1
        return (originalSplice as (...args: unknown[]) => unknown[]).apply(this, args)
      } as typeof Array.prototype.splice)
    )
    spies.push(
      spyOn(Array.prototype, 'map').mockImplementation(function (
        this: unknown[],
        ...args: unknown[]
      ) {
        counts.mapCalls += 1
        return (originalMap as (...args: unknown[]) => unknown[]).apply(this, args)
      } as typeof Array.prototype.map)
    )
    spies.push(
      spyOn(Array.prototype, 'reduce').mockImplementation(function (
        this: unknown[],
        ...args: unknown[]
      ) {
        counts.reduceCalls += 1
        return (originalReduce as (...args: unknown[]) => unknown).apply(this, args)
      } as typeof Array.prototype.reduce)
    )
    spies.push(
      spyOn(Uint8Array.prototype, 'slice').mockImplementation(function (
        this: Uint8Array,
        ...args: unknown[]
      ) {
        const copied = (originalSlice as (...args: unknown[]) => Uint8Array).apply(this, args)
        counts.sliceCalls += 1
        counts.sliceBytes += copied.byteLength
        return copied
      } as typeof Uint8Array.prototype.slice)
    )
    spies.push(
      spyOn(Uint8Array.prototype, 'set').mockImplementation(function (
        this: Uint8Array,
        ...args: unknown[]
      ) {
        counts.setCalls += 1
        const source = args[0] as { byteLength?: unknown } | undefined
        if (source && typeof source.byteLength === 'number') counts.setBytes += source.byteLength
        return (originalSet as (...args: unknown[]) => void).apply(this, args)
      } as typeof Uint8Array.prototype.set)
    )
    if (nativeToBase64) {
      spies.push(
        spyOn(
          Uint8Array.prototype as unknown as { toBase64(): string },
          'toBase64'
        ).mockImplementation(function (this: Uint8Array) {
          counts.encodeCalls += 1
          counts.encodeBytes += this.byteLength
          return originalToBase64.call(this)
        })
      )
    } else {
      spies.push(
        spyOn(globalThis, 'btoa').mockImplementation((data: string) => {
          counts.encodeCalls += 1
          counts.encodeBytes += data.length
          return originalBtoa(data)
        })
      )
    }
    counts.stringifyCalls = 0
    counts.stringifyChars = 0
    counts.shiftCalls = 0
    counts.spliceCalls = 0
    counts.mapCalls = 0
    counts.reduceCalls = 0
    counts.sliceCalls = 0
    counts.sliceBytes = 0
    counts.setCalls = 0
    counts.setBytes = 0
    counts.encodeCalls = 0
    counts.encodeBytes = 0
    const result = await run()
    return { result, counts: { ...counts } }
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
}

describe('desktop stream transport performance bounds', () => {
  test('isTypedText reads each byte once and stops at the first non-printable byte', () => {
    const target = new Uint8Array(64 * 1024).fill(0x61)
    let indexedReads = 0
    let frameGets = 0
    const bytes = new Proxy(target, {
      get(inner, property) {
        if (typeof property === 'string' && /^\d+$/.test(property)) indexedReads += 1
        return Reflect.get(inner, property, inner)
      },
    })
    const frame = new Proxy(
      { type: 'input', sequence: '0', generation: 4, bytes } as unknown as DevStreamFrame,
      {
        get(inner, property, receiver) {
          if (typeof property === 'string') frameGets += 1
          return Reflect.get(inner, property, receiver)
        },
      }
    )

    expect(isTypedText(frame)).toBe(true)
    expect(indexedReads).toBe(target.length)
    expect(frameGets).toBe(2)

    indexedReads = 0
    frameGets = 0
    target[5] = 0x1b
    expect(isTypedText(frame)).toBe(false)
    expect(indexedReads).toBe(6)
    expect(frameGets).toBe(2)

    target[5] = 0x7f
    expect(isTypedText(frame)).toBe(false)
    expect(
      isTypedText({
        type: 'input',
        sequence: '0',
        generation: 4,
        bytes: new Uint8Array([0x20, 0x7e]),
      })
    ).toBe(true)
    expect(
      isTypedText({ type: 'input', sequence: '0', generation: 4, bytes: new Uint8Array(0) })
    ).toBe(false)
    expect(isTypedText({ type: 'ack', throughSequence: '0', availableCreditBytes: 1 })).toBe(false)
  })

  test('joinTypedText merges one batch without map/reduce callbacks or extra copies', async () => {
    const firstBytes = new Uint8Array([0x61, 0x62, 0x63])
    const secondBytes = new Uint8Array([0x64, 0x65])
    let bytesReads = 0
    const first = new Proxy(
      { type: 'input', sequence: '7', generation: 4, bytes: firstBytes } as InputFrame,
      {
        get(inner, property, receiver) {
          if (property === 'bytes') bytesReads += 1
          return Reflect.get(inner, property, receiver)
        },
      }
    )
    const second = new Proxy(
      { type: 'input', sequence: '10', generation: 4, bytes: secondBytes } as InputFrame,
      {
        get(inner, property, receiver) {
          if (property === 'bytes') bytesReads += 1
          return Reflect.get(inner, property, receiver)
        },
      }
    )
    const measured = await measure(() => joinTypedText([{ frame: first }, { frame: second }]))
    const joined = measured.result
    expect(joined.type).toBe('input')
    if (joined.type !== 'input') throw new Error('expected input frame')
    expect(joined.sequence).toBe('7')
    expect(joined.generation).toBe(4)
    expect([...joined.bytes]).toEqual([0x61, 0x62, 0x63, 0x64, 0x65])
    // One read per frame for lengths and one more from the snapshot spread of first.
    expect(bytesReads).toBe(3)
    expect(measured.counts.mapCalls).toBe(0)
    expect(measured.counts.reduceCalls).toBe(0)
    expect(measured.counts.shiftCalls).toBe(0)
    expect(measured.counts.spliceCalls).toBe(0)
    expect(measured.counts.setCalls).toBe(2)
    expect(measured.counts.setBytes).toBe(5)
    expect(joined.bytes).not.toBe(firstBytes)
    expect(joinTypedText([{ frame: first }])).toBe(first)
    const ack: AckFrame = { type: 'ack', throughSequence: '0', availableCreditBytes: 1 }
    expect(joinTypedText([{ frame: ack }, { frame: first }])).toBe(ack)
  })

  test('send accounts canonical input and ack frames exactly without JSON.stringify', async () => {
    const grant = makeGrant('00000000-0000-4000-8000-00000000fe01', 'write', 'terminal-bytes-v1')
    const shell = makeShell({ holdAttach: true })
    const transport = createDesktopStreamTransport({ bridge: shell.bridge })!
    const socket = transport.connect(grant, { onFrame: () => {}, onClose: () => {} })
    const frames: InputFrame[] = [
      { type: 'input', sequence: '0', generation: 4, bytes: new Uint8Array(64 * 1024).fill(0x61) },
      {
        type: 'input',
        sequence: 'quote"slash\\',
        generation: 4,
        bytes: new Uint8Array(1024).fill(0x62),
      },
      {
        type: 'input',
        sequence: 'é\ud800',
        generation: -0,
        bytes: new Uint8Array(3).fill(0x63),
      },
    ]
    const ack: AckFrame = {
      type: 'ack',
      throughSequence: '9"x',
      availableCreditBytes: 123.5,
    }
    const expected = [
      ...frames.map(
        (frame) =>
          4 * Math.ceil(frame.bytes.byteLength / 3) + JSON.stringify({ ...frame, bytes: '' }).length
      ),
      JSON.stringify(ack).length,
    ]

    const measured = await measure(() => {
      const deltas: number[] = []
      let previous = socket.bufferedAmount!
      for (const frame of frames) {
        socket.send(frame)
        const current = socket.bufferedAmount!
        deltas.push(current - previous)
        previous = current
      }
      socket.send(ack)
      const current = socket.bufferedAmount!
      deltas.push(current - previous)
      return deltas
    })

    expect(measured.counts.stringifyCalls).toBe(0)
    expect(measured.result).toEqual(expected)
    socket.close(1000, 'done')
    shell.heldAttach?.release()
    await flush()
    expect(shell.listenerCount()).toBe(0)
  })

  test('send falls back to JSON.stringify for extra fields while keeping the exact backlog', async () => {
    const grant = makeGrant('00000000-0000-4000-8000-00000000fe02', 'write', 'file-bytes-v1')
    const shell = makeShell({ holdAttach: true })
    const transport = createDesktopStreamTransport({ bridge: shell.bridge })!
    const socket = transport.connect(grant, { onFrame: () => {}, onClose: () => {} })
    const bytes = new Uint8Array(257).fill(0x64)
    const frame = {
      type: 'input',
      sequence: '12',
      generation: 7,
      bytes,
      extra: 'kept-in-count',
    } as unknown as InputFrame
    const expected =
      4 * Math.ceil(bytes.byteLength / 3) + JSON.stringify({ ...frame, bytes: '' }).length
    const measured = await measure(() => {
      socket.send(frame)
      return socket.bufferedAmount!
    })
    expect(measured.counts.stringifyCalls).toBe(1)
    expect(measured.result).toBe(expected)
    socket.close(1000, 'done')
    shell.heldAttach?.release()
    await flush()
  })

  test('inbound data burst validates canonical envelopes without JSON.stringify or extra copies', async () => {
    const grant = makeGrant('00000000-0000-4000-8000-00000000fe03', 'read', 'file-bytes-v1')
    const shell = makeShell()
    const transport = createDesktopStreamTransport({ bridge: shell.bridge })!
    const frames: RelayFrame[] = Array.from({ length: 8 }, (_, index) => ({
      type: 'data',
      sequence: String(index * 64 * 1024),
      bytes: Buffer.alloc(64 * 1024, index).toString('base64'),
    }))
    let receivedFrames = 0
    let receivedBytes = 0
    const socket = transport.connect(grant, {
      onFrame: (frame) => {
        if (frame.type !== 'data') return
        receivedFrames += 1
        receivedBytes += frame.bytes.byteLength
      },
      onClose: () => {},
    })
    await flush()
    const measured = await measure(() => {
      for (const frame of frames) shell.publish(grant.grantId, frame)
    })
    expect(measured.counts.stringifyCalls).toBe(0)
    expect(measured.counts.sliceCalls).toBe(0)
    expect(measured.counts.setCalls).toBe(0)
    expect(measured.counts.encodeCalls).toBe(0)
    expect(measured.counts.shiftCalls).toBe(0)
    expect(measured.counts.spliceCalls).toBe(0)
    expect(measured.counts.mapCalls).toBe(0)
    expect(measured.counts.reduceCalls).toBe(0)
    expect(receivedFrames).toBe(frames.length)
    expect(receivedBytes).toBe(frames.length * 64 * 1024)
    socket.close(1000, 'done')
    await flush()
    expect(shell.listenerCount()).toBe(0)
  })

  test('idle control frames avoid JSON.stringify and keep the shared listener', async () => {
    const grant = makeGrant('00000000-0000-4000-8000-00000000fe04', 'read', 'terminal-bytes-v1')
    const shell = makeShell()
    const transport = createDesktopStreamTransport({ bridge: shell.bridge })!
    const heartbeat: RelayFrame = {
      type: 'heartbeat',
      observedAt: '2026-09-27T18:00:00.000Z',
      throughSequence: '0',
    }
    let heartbeats = 0
    const socket = transport.connect(grant, {
      onFrame: (frame) => {
        if (frame.type === 'heartbeat') heartbeats += 1
      },
      onClose: () => {},
    })
    await flush()
    const measured = await measure(() => {
      for (let index = 0; index < 512; index += 1) shell.publish(grant.grantId, heartbeat)
    })
    expect(measured.counts.stringifyCalls).toBe(0)
    expect(measured.counts.shiftCalls).toBe(0)
    expect(measured.counts.spliceCalls).toBe(0)
    expect(measured.counts.sliceCalls).toBe(0)
    expect(measured.counts.encodeCalls).toBe(0)
    expect(heartbeats).toBe(512)
    expect(shell.listenCalls()).toBe(1)
    socket.close(1000, 'done')
    await flush()
    expect(shell.listenerCount()).toBe(0)
    expect(shell.unlistenCalls()).toBe(1)
  })

  test('inbound video chunks avoid JSON.stringify and copy each chunk once', async () => {
    const grant = makeGrant(
      '00000000-0000-4000-8000-00000000fe05',
      'read',
      'browser-frames-v1',
      8 * 1024 * 1024
    )
    const shell = makeShell()
    const transport = createDesktopStreamTransport({ bridge: shell.bridge })!
    const chunkBytes = 64 * 1024
    const chunkCount = 4
    const chunkBase64 = Buffer.alloc(chunkBytes, 0x62).toString('base64')
    const chunks: RelayFrame[] = Array.from({ length: chunkCount }, (_, chunkIndex) => ({
      type: 'video_chunk',
      generation: 4,
      sequence: '1',
      timestampMs: 99,
      viewportSequence: 3,
      keyframe: true,
      width: 1280,
      height: 720,
      chunkIndex,
      chunkCount,
      byteOffset: chunkIndex * chunkBytes,
      totalBytes: chunkCount * chunkBytes,
      bytes: chunkBase64,
    }))
    let videos = 0
    let videoBytes = 0
    const socket = transport.connect(grant, {
      onFrame: (frame) => {
        if (frame.type !== 'video') return
        videos += 1
        videoBytes += frame.bytes.byteLength
      },
      onClose: () => {},
    })
    await flush()
    const measured = await measure(() => {
      for (const chunk of chunks) shell.publish(grant.grantId, chunk)
    })
    expect(measured.counts.stringifyCalls).toBe(0)
    expect(measured.counts.sliceCalls).toBe(0)
    expect(measured.counts.encodeCalls).toBe(0)
    expect(measured.counts.shiftCalls).toBe(0)
    expect(measured.counts.spliceCalls).toBe(0)
    expect(measured.counts.setCalls).toBe(chunkCount)
    expect(measured.counts.setBytes).toBe(chunkCount * chunkBytes)
    expect(videos).toBe(1)
    expect(videoBytes).toBe(chunkCount * chunkBytes)
    socket.close(1000, 'done')
    await flush()
  })

  test('inbound envelope boundary matches the strict serializer for escaped and unicode reasons', async () => {
    const streamId = '00000000-0000-4000-8000-00000000fe06'
    const encode = (frame: RelayFrame) =>
      new TextEncoder().encode(JSON.stringify({ streamId, frame })).length

    const baseFrame = { type: 'close' as const, code: 'normal' }
    const emptyReasonBytes = encode({ ...baseFrame, reason: '' })
    const asciiFill = MAX_ENVELOPE_BYTES - emptyReasonBytes
    const unicodePrefix = 'é'.repeat(500)
    const unicodeRemaining = MAX_ENVELOPE_BYTES - emptyReasonBytes - unicodePrefix.length * 2
    const surrogatePrefix = '\ud800'.repeat(100)
    const surrogateRemaining = MAX_ENVELOPE_BYTES - emptyReasonBytes - surrogatePrefix.length * 6

    const cases = [
      { reason: 'a'.repeat(asciiFill), accepted: true },
      { reason: 'a'.repeat(asciiFill + 1), accepted: false },
      {
        reason: unicodePrefix + 'a'.repeat(unicodeRemaining),
        accepted: true,
      },
      {
        reason: unicodePrefix + 'a'.repeat(unicodeRemaining + 1),
        accepted: false,
      },
      {
        reason: surrogatePrefix + 'a'.repeat(surrogateRemaining),
        accepted: true,
      },
      {
        reason: surrogatePrefix + 'a'.repeat(surrogateRemaining + 1),
        accepted: false,
      },
    ]

    for (const { reason, accepted } of cases) {
      const frame: RelayFrame = { ...baseFrame, reason }
      expect(encode(frame)).toBe(accepted ? MAX_ENVELOPE_BYTES : MAX_ENVELOPE_BYTES + 1)
      const grant = makeGrant(streamId, 'read', 'file-bytes-v1')
      const shell = makeShell()
      const transport = createDesktopStreamTransport({ bridge: shell.bridge })!
      const received: DevStreamFrame[] = []
      const closes: number[] = []
      const socket = transport.connect(grant, {
        onFrame: (value) => received.push(value),
        onClose: (code) => closes.push(code),
      })
      await flush()
      shell.publish(streamId, frame)
      await flush()
      if (accepted) {
        expect(received).toHaveLength(1)
        expect(received[0]).toMatchObject({ type: 'close', code: 'normal', reason })
        expect(closes).toEqual([])
      } else {
        expect(received).toHaveLength(1)
        expect(received[0]).toMatchObject({
          type: 'error',
          error: { code: 'invalid_state' },
        })
        expect(closes).toEqual([1008])
      }
      socket.close(1000, 'done')
      await flush()
      expect(shell.listenerCount()).toBe(0)
    }
  })

  test('non-canonical inbound frames still get the strict envelope and shape checks', async () => {
    const streamId = '00000000-0000-4000-8000-00000000fe07'
    const grant = makeGrant(streamId, 'read', 'file-bytes-v1')
    const shell = makeShell()
    const transport = createDesktopStreamTransport({ bridge: shell.bridge })!
    const received: DevStreamFrame[] = []
    const closes: number[] = []
    const socket = transport.connect(grant, {
      onFrame: (value) => received.push(value),
      onClose: (code) => closes.push(code),
    })
    await flush()

    // A small extra field falls through to the strict serializer and still delivers.
    const acceptedExtra = {
      type: 'data',
      sequence: '0',
      bytes: Buffer.from('ok').toString('base64'),
      extra: 'small',
    } as unknown as RelayFrame
    const measuredExtra = await measure(() => shell.publish(streamId, acceptedExtra))
    expect(measuredExtra.counts.stringifyCalls).toBe(1)
    expect(received.at(-1)).toMatchObject({ type: 'data', sequence: '0' })

    // Oversized extra fields and a non-enumerable toJSON are rejected fail-closed.
    shell.publish(streamId, {
      type: 'data',
      sequence: '1',
      bytes: Buffer.from('ok').toString('base64'),
      extra: 'x'.repeat(MAX_ENVELOPE_BYTES),
    })
    expect(received.at(-1)).toMatchObject({ type: 'error', error: { code: 'invalid_state' } })
    expect(closes).toEqual([1008])
    await flush()
    expect(shell.listenerCount()).toBe(0)

    const grant2 = makeGrant(streamId, 'read', 'file-bytes-v1')
    const shell2 = makeShell()
    const transport2 = createDesktopStreamTransport({ bridge: shell2.bridge })!
    const got2: DevStreamFrame[] = []
    const socket2 = transport2.connect(grant2, {
      onFrame: (value) => got2.push(value),
      onClose: () => {},
    })
    await flush()
    const withToJson: Record<string, unknown> = { type: 'close', code: 'normal' }
    Object.defineProperty(withToJson, 'toJSON', {
      enumerable: false,
      value: () => ({
        type: 'close',
        code: 'normal',
        reason: 'y'.repeat(MAX_ENVELOPE_BYTES),
      }),
    })
    shell2.publish(streamId, withToJson)
    expect(got2.at(-1)).toMatchObject({ type: 'error', error: { code: 'invalid_state' } })
    socket2.close(1000, 'done')
    await flush()

    socket.close(1000, 'done')
    await flush()
  })

  test('video chunks with page state keep the strict fallback and still reassemble', async () => {
    const grant = makeGrant(
      '00000000-0000-4000-8000-00000000fe08',
      'read',
      'browser-frames-v1',
      8 * 1024 * 1024
    )
    const shell = makeShell()
    const transport = createDesktopStreamTransport({ bridge: shell.bridge })!
    const chunkBytes = 64 * 1024
    const page = { scrollX: 0, scrollY: 120, scale: 1 }
    const chunks: RelayFrame[] = [0, 1].map((chunkIndex) => ({
      type: 'video_chunk',
      generation: 4,
      sequence: '7',
      timestampMs: 12,
      viewportSequence: 1,
      keyframe: true,
      width: 800,
      height: 600,
      chunkIndex,
      chunkCount: 2,
      byteOffset: chunkIndex * chunkBytes,
      totalBytes: chunkBytes * 2,
      bytes: Buffer.alloc(chunkBytes, 0x63).toString('base64'),
      ...(chunkIndex === 0 ? { page } : {}),
    }))
    let video: Extract<DevStreamFrame, { type: 'video' }> | undefined
    const socket = transport.connect(grant, {
      onFrame: (frame) => {
        if (frame.type === 'video') video = frame
      },
      onClose: () => {},
    })
    await flush()
    const measured = await measure(() => {
      for (const chunk of chunks) shell.publish(grant.grantId, chunk)
    })
    expect(measured.counts.stringifyCalls).toBe(1)
    expect(video?.page).toEqual(page)
    expect(video?.bytes.byteLength).toBe(chunkBytes * 2)
    socket.close(1000, 'done')
    await flush()
  })

  test('write burst batches in linear time without shifts, JSON.stringify or array callbacks', async () => {
    const grant = makeGrant('00000000-0000-4000-8000-00000000fe09', 'write', 'terminal-bytes-v1')
    const shell = makeShell()
    const transport = createDesktopStreamTransport({ bridge: shell.bridge })!
    const socket = transport.connect(grant, { onFrame: () => {}, onClose: () => {} })
    await flush()
    const frameCount = 1024
    const frames: InputFrame[] = Array.from({ length: frameCount }, (_, index) => ({
      type: 'input',
      sequence: String(index * 8),
      generation: 4,
      bytes: new Uint8Array(8).fill(0x61),
    }))

    const measured = await measure(async () => {
      for (const frame of frames) socket.send(frame)
      let guard = 0
      while (socket.bufferedAmount !== 0 && guard < 10000) {
        await Promise.resolve()
        guard += 1
      }
      await Promise.resolve()
    })

    expect(measured.counts.stringifyCalls).toBe(0)
    expect(measured.counts.shiftCalls).toBe(0)
    expect(measured.counts.spliceCalls).toBe(0)
    expect(measured.counts.mapCalls).toBe(0)
    expect(measured.counts.reduceCalls).toBe(0)
    expect(measured.counts.sliceCalls).toBe(frameCount)
    expect(measured.counts.sliceBytes).toBe(frameCount * 8)
    expect(measured.counts.setBytes).toBeLessThanOrEqual(frameCount * 8)
    expect(measured.counts.encodeCalls).toBe(2)
    expect(measured.counts.encodeBytes).toBe(frameCount * 8)
    expect(socket.bufferedAmount).toBe(0)
    expect(shell.frameInvokes).toHaveLength(2)
    expect(shell.frameInvokes[0]!.frame.sequence).toBe('0')
    expect(shell.frameInvokes[0]!.frame.bytes).toBe(Buffer.alloc(8, 0x61).toString('base64'))
    expect(shell.frameInvokes[1]!.frame.sequence).toBe('8')
    expect(
      Buffer.from(String(shell.frameInvokes[1]!.frame.bytes), 'base64').equals(
        Buffer.alloc((frameCount - 1) * 8, 0x61)
      )
    ).toBe(true)
    socket.close(1000, 'done')
    await flush()
    expect(shell.listenerCount()).toBe(0)
  })

  test('dispose releases a queued burst without copying or encoding undeliverable frames', async () => {
    const grant = makeGrant('00000000-0000-4000-8000-00000000fe0a', 'write', 'terminal-bytes-v1')
    const shell = makeShell({ holdFrame: true })
    const transport = createDesktopStreamTransport({ bridge: shell.bridge })!
    let closes = 0
    const socket = transport.connect(grant, {
      onFrame: () => {},
      onClose: () => {
        closes += 1
      },
    })
    await flush()
    const frameCount = 256
    const frames: InputFrame[] = Array.from({ length: frameCount }, (_, index) => ({
      type: 'input',
      sequence: String(index * 8),
      generation: 4,
      bytes: new Uint8Array(8).fill(0x64),
    }))

    const measured = await measure(async () => {
      for (const frame of frames) socket.send(frame)
      await flush(2)
      socket.close(1000, 'disposed')
      shell.heldFrame?.release()
      await flush()
    })

    expect(measured.counts.stringifyCalls).toBe(0)
    expect(measured.counts.shiftCalls).toBe(0)
    expect(measured.counts.spliceCalls).toBe(0)
    expect(measured.counts.mapCalls).toBe(0)
    expect(measured.counts.reduceCalls).toBe(0)
    expect(measured.counts.sliceCalls).toBe(frameCount)
    expect(measured.counts.sliceBytes).toBe(frameCount * 8)
    expect(measured.counts.setCalls).toBe(0)
    expect(measured.counts.encodeCalls).toBe(1)
    expect(measured.counts.encodeBytes).toBe(8)
    expect(shell.frameInvokes).toHaveLength(1)
    expect(shell.closeInvokes()).toBe(1)
    expect(closes).toBe(1)
    expect(socket.bufferedAmount).toBe(0)
    expect(shell.listenerCount()).toBe(0)
  })

  test.each([
    [0x03, 1],
    [0x61, 4],
  ])('sustained input byte %s releases consumed queue slots', async (byte, batchSize) => {
    const grant = makeGrant('00000000-0000-4000-8000-00000000fe0b', 'write', 'terminal-bytes-v1')
    const shell = makeShell({ holdFrame: true })
    const transport = createDesktopStreamTransport({ bridge: shell.bridge })!
    const socket = transport.connect(grant, { onFrame: () => {}, onClose: () => {} })
    await flush()
    const frameBytes = 16 * 1024
    let next = 0
    const send = () =>
      socket.send({
        type: 'input',
        sequence: String(next++ * frameBytes),
        generation: 4,
        bytes: new Uint8Array(frameBytes).fill(byte),
      })

    // Observe the actual queue by intercepting its first synchronous enqueue.
    // No GC timing or heap statistics are needed to establish whether a slot holds a reference.
    let outgoing: unknown[] | undefined
    const push = spyOn(Array.prototype, 'push')
    try {
      send()
    } finally {
      const enqueue = push.mock.calls.findIndex(([item]) => {
        const pending = item as { frame?: InputFrame; bytes?: number } | undefined
        return (
          pending?.frame?.type === 'input' &&
          pending.frame.sequence === '0' &&
          pending.bytes !== undefined
        )
      })
      outgoing = push.mock.contexts[enqueue] as unknown[] | undefined
      push.mockRestore()
    }

    try {
      expect(outgoing).toBeDefined()
      // Sustain a small nonempty backlog of single control frames or batches of printable input.
      // After 77 invokes, stale references would retain more than 1 MiB of consumed input.
      const queueSize = batchSize * 2
      for (let index = 0; index < queueSize; index += 1) send()
      for (let index = 0; index < 77; index += 1) {
        expect(shell.heldFrame).toBeDefined()
        shell.heldFrame!.release()
        await flush()
        for (let count = 0; count < batchSize; count += 1) send()
      }

      expect(shell.frameInvokes).toHaveLength(78)
      expect(socket.bufferedAmount).toBeLessThan(300 * 1024)
      const pending = outgoing!.filter(Boolean) as { frame: InputFrame }[]
      expect(pending.map(({ frame }) => frame.sequence)).toEqual(
        Array.from({ length: queueSize }, (_, index) =>
          String((next - queueSize + index) * frameBytes)
        )
      )
      for (let index = 0; index < shell.frameInvokes.length; index += 1) {
        const sequence = index === 0 ? 0 : 1 + (index - 1) * batchSize
        expect(shell.frameInvokes[index]!.frame.sequence).toBe(String(sequence * frameBytes))
      }
    } finally {
      socket.close(1000, 'done')
      shell.heldFrame?.release()
      await flush()
    }
    expect(socket.bufferedAmount).toBe(0)
    expect(shell.listenerCount()).toBe(0)
  })
})
