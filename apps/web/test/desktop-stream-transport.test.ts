/*
 * The desktop `DevRuntimeService.streams()` transport (#399 residue), driven
 * against a fake shell relay: grant → attach → frames → ack → close. The fake
 * byte-halves mirror the provider contract (offset-sequenced data frames under
 * a 1 MiB credit window, generation-stamped contiguous input, `normal` close
 * after the transfer settles). Proves the renderer never fabricates attach
 * proofs, falls back typed when the surface is absent, and round-trips large
 * files through the pure client model.
 */
import { describe, expect, jest, test } from 'bun:test'

import { type DevStreamFrame, type DevStreamGrant } from '@adea-ai/types/dev-runtime'
import {
  BROWSER_VIDEO_FRAME_BYTES_MAX,
  encodeDevStreamVideoRelayChunks,
} from '@adea-ai/types/dev-runtime-video'
import { readFileViaStream, writeFileViaStream } from '@adea-ai/dev-view/files/file-stream'
import { BROWSER_VIDEO_REASSEMBLY_TIMEOUT_MS } from '../src/lib/browser-video-reassembly'

import {
  createDesktopStreamTransport,
  FILE_STREAM_RELAY_EVENT,
  fromRelayFrame,
  type RelayFrame,
} from '../src/lib/desktop-stream-transport'
import type { DesktopShell } from '../src/lib/desktop-bridge'

const CHANNEL = '00000000-0000-4000-8000-00000000c1a5'
const CREDENTIAL = '00000000-0000-4000-8000-00000000c2e2'
const CREDIT_HIGH_WATER = 1024 * 1024

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function makeGrant(
  direction: 'read' | 'write',
  protocol: DevStreamGrant['protocol'] = 'file-bytes-v1'
): DevStreamGrant {
  return {
    schemaVersion: 1,
    grantId: '00000000-0000-4000-8000-00000000fe01',
    protocol,
    channelId: CHANNEL,
    scope,
    resource: { kind: 'workspace_root', id: 'wt-1', generation: 4 },
    direction,
    fromSequence: '0',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxFrameBytes: protocol === 'browser-frames-v1' ? BROWSER_VIDEO_FRAME_BYTES_MAX : 64 * 1024,
  }
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

function fromBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'base64'))
}

type FakeOptions = {
  refuseOpen?: { code: string; message: string }
}

/**
 * The fake shell relay: signed-attach surface plus byte-halves that honor the
 * provider contract — credit-windowed offset reads and contiguous input
 * writes that settle `normal` only when the declared length is received.
 */
function fakeShell(grants: DevStreamGrant[], options?: FakeOptions) {
  const listeners = new Set<(payload: unknown) => void>()
  const spent = new Set<string>()
  const pendingBytes = new Map<string, Uint8Array>()
  const declaredWrites = new Map<string, number>()
  const attachRequests: {
    grantId: string
    requestId: string
    nonce: string
    fromSequence: string
  }[] = []
  const openAttaches: { grantId: string; proof: string }[] = []
  const clientFrames: { streamId: string; frame: DevStreamFrame }[] = []
  const inputReceipts: { streamId: string; received: number }[] = []
  const settled: string[] = []

  type Session = {
    grant: DevStreamGrant
    bytes?: Uint8Array
    cursor: number
    outstanding: number
    received: number
    writeLength: number
  }
  const sessions = new Map<string, Session>()

  function publish(streamId: string, frame: DevStreamFrame): void {
    const relayFrame =
      frame.type === 'data' || frame.type === 'input'
        ? {
            type: frame.type,
            sequence: frame.sequence,
            ...(frame.type === 'input' ? { generation: frame.generation } : {}),
            bytes: toBase64(frame.bytes),
          }
        : frame
    for (const listener of listeners) listener({ payload: { streamId, frame: relayFrame } })
  }

  function pump(grantId: string): void {
    const session = sessions.get(grantId)
    if (!session || session.grant.direction !== 'read' || !session.bytes) return
    while (session.outstanding < CREDIT_HIGH_WATER && session.cursor < session.bytes.byteLength) {
      const end = Math.min(session.cursor + session.grant.maxFrameBytes, session.bytes.byteLength)
      publish(grantId, {
        type: 'data',
        sequence: String(session.cursor),
        bytes: session.bytes.slice(session.cursor, end),
      })
      session.outstanding += end - session.cursor
      session.cursor = end
    }
    if (session.cursor >= session.bytes.byteLength && session.outstanding === 0) {
      publish(grantId, { type: 'close', code: 'normal', reason: 'bulk read complete' })
      settled.push(grantId)
    }
  }

  function onClientFrame(streamId: string, frame: DevStreamFrame): void {
    const session = sessions.get(streamId)
    if (!session) return
    if (frame.type === 'ack') {
      session.outstanding = Math.max(0, session.outstanding - frame.availableCreditBytes)
      pump(streamId)
      return
    }
    if (frame.type === 'input') {
      if (frame.generation !== session.grant.resource.generation) {
        publish(streamId, {
          type: 'error',
          error: { code: 'stale_generation', retryable: false, message: 'stale generation' },
        })
        return
      }
      if (BigInt(frame.sequence) !== BigInt(session.received)) {
        publish(streamId, {
          type: 'error',
          error: { code: 'file_changed', retryable: false, message: 'chunks must be contiguous' },
        })
        return
      }
      session.received += frame.bytes.byteLength
      inputReceipts.push({ streamId, received: session.received })
      if (session.received >= session.writeLength) {
        publish(streamId, { type: 'close', code: 'normal', reason: 'bulk write complete' })
        settled.push(streamId)
      }
    }
  }

  const bridge: DesktopShell = {
    invoke: (async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'desktop_file_stream_open') {
        const attach = (args?.attach ?? {}) as { grantId?: string; proof?: string }
        if (options?.refuseOpen) {
          return {
            status: 'refused',
            code: options.refuseOpen.code,
            message: options.refuseOpen.message,
          }
        }
        const grant = grants.find((candidate) => candidate.grantId === attach.grantId)
        if (!grant || spent.has(grant.grantId)) {
          return {
            status: 'refused',
            code: spent.has(grant?.grantId ?? '') ? 'replay_rejected' : 'not_found',
            message: 'grant is unknown or spent',
          }
        }
        openAttaches.push({ grantId: grant.grantId, proof: String(attach.proof) })
        spent.add(grant.grantId)
        sessions.set(grant.grantId, {
          grant,
          bytes: pendingBytes.get(grant.grantId),
          cursor: 0,
          outstanding: 0,
          received: 0,
          writeLength: declaredWrites.get(grant.grantId) ?? 0,
        })
        publish(grant.grantId, {
          type: 'opened',
          protocol: grant.protocol,
          generation: grant.resource.generation,
          nextSequence: grant.fromSequence,
        })
        if (grant.direction === 'read') pump(grant.grantId)
        return { status: 'granted', grant }
      }
      if (cmd === 'desktop_file_stream_frame') {
        const streamId = String(args?.streamId ?? '')
        const payload = args?.frame as Record<string, unknown>
        clientFrames.push({ streamId, frame: payload as unknown as DevStreamFrame })
        if (!sessions.has(streamId)) {
          return { status: 'refused', code: 'not_found', message: 'no live stream' }
        }
        if (payload.type === 'ack') {
          onClientFrame(streamId, {
            type: 'ack',
            throughSequence: String(payload.throughSequence),
            availableCreditBytes: Number(payload.availableCreditBytes),
          })
        } else if (payload.type === 'input') {
          onClientFrame(streamId, {
            type: 'input',
            sequence: String(payload.sequence),
            generation: Number(payload.generation),
            bytes: fromBase64(String(payload.bytes)),
          })
        }
        return { status: 'accepted' }
      }
      if (cmd === 'desktop_file_stream_close') {
        const streamId = String(args?.streamId ?? '')
        sessions.delete(streamId)
        settled.push(streamId)
        return { status: 'accepted' }
      }
      throw new Error(`unexpected command: ${cmd}`)
    }) as DesktopShell['invoke'],
    listen: (async (event: string, handler: (payload: unknown) => void) => {
      if (event !== FILE_STREAM_RELAY_EVENT) throw new Error(`unexpected event: ${event}`)
      listeners.add(handler)
      return () => {
        listeners.delete(handler)
      }
    }) as DesktopShell['listen'],
    streamAttachProof: async (request) => {
      attachRequests.push({ ...request })
      return {
        channelId: CHANNEL,
        clientCredentialId: CREDENTIAL,
        proof: `signed:${request.grantId}`,
      }
    },
  }

  return {
    bridge,
    attachRequests,
    openAttaches,
    clientFrames,
    inputReceipts,
    settled,
    /** Feeds the fake's byte payload for a read grant (the "file" on disk). */
    serveBytes(grantId: string, bytes: Uint8Array): void {
      pendingBytes.set(grantId, bytes)
      const session = sessions.get(grantId)
      if (session) session.bytes = bytes
    },
    /** Declares the write length a grant's transfer must complete with. */
    serveWrite(grantId: string, byteLength: number): void {
      declaredWrites.set(grantId, byteLength)
      const session = sessions.get(grantId)
      if (session) session.writeLength = byteLength
    },
    listenerCount: () => listeners.size,
    publishRelayFrame(streamId: string, frame: unknown): void {
      for (const listener of listeners) listener({ payload: { streamId, frame } })
    },
  }
}

describe('createDesktopStreamTransport', () => {
  test('round-trips a large read through credit-windowed fake byte-halves', async () => {
    const grant = makeGrant('read')
    const fake = fakeShell([grant])
    const transport = createDesktopStreamTransport({ bridge: fake.bridge })
    expect(transport).toBeDefined()
    if (!transport) throw new Error('transport missing')

    // 1.5 MiB — forces multiple 1 MiB credit windows through the fake.
    const file = new Uint8Array(Math.floor(1.5 * 1024 * 1024))
    for (let index = 0; index < file.length; index += 1) file[index] = (index * 89 + 13) % 256
    fake.serveBytes(grant.grantId, file)

    const bytes = await readFileViaStream(transport, grant)
    expect(bytes.byteLength).toBe(file.byteLength)
    expect(bytes).toEqual(file)

    // The attach carried the bridge-signed proof, bound to this grant.
    expect(fake.attachRequests[0]).toMatchObject({ grantId: grant.grantId, fromSequence: '0' })
    expect(fake.attachRequests[0]?.nonce.length).toBeGreaterThanOrEqual(22)
    expect(fake.openAttaches[0]?.proof).toBe(`signed:${grant.grantId}`)
    // Credit flowed back across more than one window.
    const acks = fake.clientFrames.filter((entry) => entry.frame.type === 'ack')
    expect(acks.length).toBeGreaterThan(2)
    // The event subscription unwound once the stream settled.
    await Bun.sleep(0)
    expect(fake.listenerCount()).toBe(0)
  })

  test('writes contiguous generation-stamped input and settles on normal close', async () => {
    const grant = makeGrant('write')
    const fake = fakeShell([grant])
    const transport = createDesktopStreamTransport({ bridge: fake.bridge })
    if (!transport) throw new Error('transport missing')

    const content = new Uint8Array(300 * 1024)
    for (let index = 0; index < content.length; index += 1) content[index] = index % 251
    fake.serveWrite(grant.grantId, content.byteLength)
    await writeFileViaStream(transport, grant, content)

    const inputs = fake.clientFrames.filter((entry) => entry.frame.type === 'input')
    expect(inputs.length).toBe(Math.ceil(content.byteLength / grant.maxFrameBytes))
    expect(fake.inputReceipts.at(-1)?.received).toBe(content.byteLength)
    expect(fake.settled).toContain(grant.grantId)
  })

  test('reassembles authenticated browser chunks before exposing video to the consumer', async () => {
    const grant = makeGrant('read', 'browser-frames-v1')
    const fake = fakeShell([grant])
    const transport = createDesktopStreamTransport({ bridge: fake.bridge })
    if (!transport) throw new Error('transport missing')
    const received: DevStreamFrame[] = []
    const socket = transport.connect(grant, {
      onFrame: (frame) => received.push(frame),
      onClose: () => {},
    })
    await Bun.sleep(0)

    const frame = {
      type: 'video' as const,
      sequence: '11',
      timestampMs: 99,
      generation: grant.resource.generation,
      viewportSequence: 3,
      width: 1280,
      height: 720,
      keyframe: true,
      bytes: Uint8Array.from({ length: 65_537 }, (_, index) => index % 251),
    }
    const chunks = encodeDevStreamVideoRelayChunks(frame)
    expect(chunks).toHaveLength(2)
    fake.publishRelayFrame(grant.grantId, chunks[0])
    expect(received.some((item) => item.type === 'video')).toBe(false)
    expect(fake.clientFrames.some((item) => item.frame.type === 'ack')).toBe(false)

    fake.publishRelayFrame(grant.grantId, chunks[1])
    expect(received.find((item) => item.type === 'video')).toEqual(frame)
    socket.send({
      type: 'ack',
      throughSequence: frame.sequence,
      availableCreditBytes: frame.bytes.byteLength,
    })
    await Bun.sleep(0)
    expect(fake.clientFrames.some((item) => item.frame.type === 'ack')).toBe(true)
    socket.close(1000, 'test complete')
    await Bun.sleep(0)
    expect(fake.listenerCount()).toBe(0)
  })

  test('fails and closes a browser stream when an incomplete frame times out without ack', async () => {
    jest.useFakeTimers()
    try {
      const grant = makeGrant('read', 'browser-frames-v1')
      const fake = fakeShell([grant])
      const transport = createDesktopStreamTransport({ bridge: fake.bridge })
      if (!transport) throw new Error('transport missing')
      const received: DevStreamFrame[] = []
      const closes: Array<{ code: number; reason: string }> = []
      transport.connect(grant, {
        onFrame: (frame) => received.push(frame),
        onClose: (code, reason) => closes.push({ code, reason }),
      })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()

      const chunks = encodeDevStreamVideoRelayChunks({
        type: 'video',
        sequence: '12',
        timestampMs: 100,
        generation: grant.resource.generation,
        viewportSequence: 3,
        width: 1280,
        height: 720,
        keyframe: true,
        bytes: new Uint8Array(65_537),
      })
      fake.publishRelayFrame(grant.grantId, chunks[0])
      expect(received.some((frame) => frame.type === 'video')).toBe(false)
      jest.advanceTimersByTime(BROWSER_VIDEO_REASSEMBLY_TIMEOUT_MS)

      expect(received).toContainEqual({
        type: 'error',
        error: expect.objectContaining({ code: 'timeout', retryable: true }),
      })
      expect(closes).toEqual([{ code: 1008, reason: 'timeout' }])
      await Promise.resolve()
      await Promise.resolve()
      expect(fake.clientFrames.some((entry) => entry.frame.type === 'ack')).toBe(false)
      expect(fake.settled).toContain(grant.grantId)
      expect(fake.listenerCount()).toBe(0)
    } finally {
      jest.clearAllTimers()
      jest.useRealTimers()
    }
  })

  test('falls back typed when the bridge predates the relay surface', () => {
    const legacyBridge: DesktopShell = {
      invoke: (async () => ({})) as DesktopShell['invoke'],
      listen: (async () => () => {}) as DesktopShell['listen'],
    }
    expect(createDesktopStreamTransport({ bridge: legacyBridge })).toBeUndefined()
  })

  test('surfaces a typed capability refusal instead of a string error', async () => {
    const grant = makeGrant('read')
    const fake = fakeShell([grant], {
      refuseOpen: { code: 'capability_unavailable', message: 'no provider is registered' },
    })
    const transport = createDesktopStreamTransport({ bridge: fake.bridge })
    if (!transport) throw new Error('transport missing')
    await expect(readFileViaStream(transport, grant)).rejects.toMatchObject({
      error: { code: 'capability_unavailable', message: 'no provider is registered' },
    })
  })

  test('a replayed grant attach is refused typed', async () => {
    const grant = makeGrant('read')
    const fake = fakeShell([grant])
    const transport = createDesktopStreamTransport({ bridge: fake.bridge })
    if (!transport) throw new Error('transport missing')
    fake.serveBytes(grant.grantId, new TextEncoder().encode('tiny'))
    await readFileViaStream(transport, grant)
    await expect(readFileViaStream(transport, grant)).rejects.toMatchObject({
      error: { code: 'replay_rejected' },
    })
  })
})

describe('desktop stream relay backlog and disposal', () => {
  test('measures queued and in-flight bytes and retains the submitted input snapshot', async () => {
    const grant = makeGrant('write')
    const fake = fakeShell([grant])
    fake.serveWrite(grant.grantId, 128)
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const bridge: DesktopShell = {
      ...fake.bridge,
      invoke: (async (command, args) => {
        if (command === 'desktop_file_stream_frame') await held
        return fake.bridge.invoke(command, args)
      }) as DesktopShell['invoke'],
    }
    const transport = createDesktopStreamTransport({ bridge })!
    const socket = transport.connect(grant, { onFrame: () => {}, onClose: () => {} })
    const bytes = new Uint8Array(64).fill(7)
    socket.send({ type: 'input', sequence: '0', generation: 4, bytes })
    bytes.fill(9)
    expect(socket.bufferedAmount).toBeGreaterThan(64)
    await Bun.sleep(0)
    expect(socket.bufferedAmount).toBeGreaterThan(64)
    expect(fake.clientFrames).toHaveLength(0)
    release()
    await Bun.sleep(0)
    expect(socket.bufferedAmount).toBe(0)
    const payload = fake.clientFrames[0]!.frame as unknown as { bytes: string }
    expect(fromBase64(payload.bytes)).toEqual(new Uint8Array(64).fill(7))
    socket.close(1000, 'test complete')
    await Bun.sleep(0)
    expect(fake.listenerCount()).toBe(0)
  })

  test('bounds terminal input queued before attach with the canonical backpressure error', async () => {
    const grant = makeGrant('write', 'terminal-bytes-v1')
    const fake = fakeShell([grant])
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const bridge: DesktopShell = {
      ...fake.bridge,
      streamAttachProof: async (request) => {
        await held
        return fake.bridge.streamAttachProof!(request)
      },
    }
    const frames: DevStreamFrame[] = []
    const socket = createDesktopStreamTransport({ bridge })!.connect(grant, {
      onFrame: (frame) => frames.push(frame),
      onClose: () => {},
    })
    for (let index = 0; index < 17; index += 1) {
      socket.send({
        type: 'input',
        sequence: String(index * 65536),
        generation: 4,
        bytes: new Uint8Array(65536),
      })
    }
    expect(frames).toContainEqual({
      type: 'error',
      error: expect.objectContaining({ code: 'backpressure', retryable: false }),
    })
    expect(socket.open).toBe(false)
    expect(socket.bufferedAmount).toBe(0)
    release()
    await Bun.sleep(0)
    expect(fake.openAttaches).toHaveLength(0)
    expect(fake.listenerCount()).toBe(0)
    expect(fake.clientFrames).toHaveLength(0)
  })

  test('a close while event subscription is pending disposes the late subscription without opening', async () => {
    const grant = makeGrant('read')
    const fake = fakeShell([grant])
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const bridge: DesktopShell = {
      ...fake.bridge,
      listen: (async (event, handler) => {
        const unsubscribe = await fake.bridge.listen(event, handler)
        await held
        return unsubscribe
      }) as DesktopShell['listen'],
    }
    const socket = createDesktopStreamTransport({ bridge })!.connect(grant, {
      onFrame: () => {},
      onClose: () => {},
    })
    await Bun.sleep(0)
    expect(fake.listenerCount()).toBe(1)
    socket.close(1000, 'view disposed')
    release()
    await Bun.sleep(0)
    expect(fake.listenerCount()).toBe(0)
    expect(fake.openAttaches).toHaveLength(0)
  })
  test('a late host open after local close is retired and never flushes retained input', async () => {
    const grant = makeGrant('write')
    const fake = fakeShell([grant])
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const bridge: DesktopShell = {
      ...fake.bridge,
      invoke: (async (command, args) => {
        if (command === 'desktop_file_stream_open') await held
        return fake.bridge.invoke(command, args)
      }) as DesktopShell['invoke'],
    }
    const socket = createDesktopStreamTransport({ bridge })!.connect(grant, {
      onFrame: () => {},
      onClose: () => {},
    })
    socket.send({ type: 'input', sequence: '0', generation: 4, bytes: new Uint8Array(64) })
    await Bun.sleep(0)
    socket.close(1000, 'view disposed')
    release()
    await Bun.sleep(0)
    expect(fake.openAttaches).toHaveLength(1)
    expect(fake.settled.filter((id) => id === grant.grantId)).toHaveLength(2)
    expect(fake.clientFrames).toHaveLength(0)
    expect(fake.listenerCount()).toBe(0)
    expect(socket.bufferedAmount).toBe(0)
  })

  test('close prevents queued deliveries behind an in-flight invoke from reaching the host', async () => {
    const grant = makeGrant('write')
    const fake = fakeShell([grant])
    fake.serveWrite(grant.grantId, 192)
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const bridge: DesktopShell = {
      ...fake.bridge,
      invoke: (async (command, args) => {
        if (command === 'desktop_file_stream_frame') await held
        return fake.bridge.invoke(command, args)
      }) as DesktopShell['invoke'],
    }
    const socket = createDesktopStreamTransport({ bridge })!.connect(grant, {
      onFrame: () => {},
      onClose: () => {},
    })
    await Bun.sleep(0)
    for (let index = 0; index < 3; index += 1) {
      socket.send({
        type: 'input',
        sequence: String(index * 64),
        generation: 4,
        bytes: new Uint8Array(64),
      })
    }
    await Bun.sleep(0)
    socket.close(1000, 'view disposed')
    release()
    await Bun.sleep(0)
    expect(fake.clientFrames).toHaveLength(1)
    expect(socket.bufferedAmount).toBe(0)
    expect(fake.listenerCount()).toBe(0)
  })
  test('text typed during a round trip leaves in one frame, and Enter or a reply keeps its own', async () => {
    const grant = makeGrant('write', 'terminal-bytes-v1')
    const fake = fakeShell([grant])
    fake.serveWrite(grant.grantId, 1024)
    const releases: (() => void)[] = []
    const bridge: DesktopShell = {
      ...fake.bridge,
      invoke: (async (command, args) => {
        if (command === 'desktop_file_stream_frame')
          await new Promise<void>((resolve) => releases.push(resolve))
        return fake.bridge.invoke(command, args)
      }) as DesktopShell['invoke'],
    }
    const socket = createDesktopStreamTransport({ bridge })!.connect(grant, {
      onFrame: () => {},
      onClose: () => {},
    })
    await Bun.sleep(0)
    let sequence = 0
    for (const data of ['l', 's', ' ', '-', 'é', '\r', '\x1b[I', 'a', 'b', '\x7f', 'c']) {
      const bytes = new TextEncoder().encode(data)
      socket.send({ type: 'input', sequence: String(sequence), generation: 4, bytes })
      sequence += bytes.byteLength
    }
    for (let turn = 0; turn < 20 && socket.bufferedAmount > 0; turn += 1) {
      releases.shift()?.()
      await Bun.sleep(0)
    }
    const sent = fake.clientFrames.map(
      ({ frame }) => frame as unknown as { sequence: string; bytes: string }
    )
    expect(sent.map(({ bytes }) => new TextDecoder().decode(fromBase64(bytes)))).toEqual([
      'l',
      's -é',
      '\r',
      '\x1b[I',
      'ab',
      '\x7f',
      'c',
    ])
    expect(sent.map((frame) => frame.sequence)).toEqual(['0', '1', '6', '7', '10', '12', '13'])
    expect(socket.bufferedAmount).toBe(0)
    socket.close(1000, 'test complete')
  })

  test('joined text stays within the frame limit, and file bytes are never joined', async () => {
    for (const [protocol, expected] of [
      ['terminal-bytes-v1', [1, 65536, 2]],
      ['file-bytes-v1', [1, 65535, 1, 2]],
    ] as const) {
      const grant = makeGrant('write', protocol)
      const fake = fakeShell([grant])
      fake.serveWrite(grant.grantId, 1 << 20)
      const socket = createDesktopStreamTransport({ bridge: fake.bridge })!.connect(grant, {
        onFrame: () => {},
        onClose: () => {},
      })
      await Bun.sleep(0)
      let sequence = 0
      for (const size of [1, 65535, 1, 2]) {
        const bytes = new Uint8Array(size).fill(0x61)
        socket.send({ type: 'input', sequence: String(sequence), generation: 4, bytes })
        sequence += size
      }
      await Bun.sleep(5)
      expect(
        fake.clientFrames.map(
          ({ frame }) => fromBase64((frame as unknown as { bytes: string }).bytes).byteLength
        )
      ).toEqual([...expected])
      socket.close(1000, 'test complete')
    }
  })

  test('zero-byte terminal inputs cannot create an unbounded pre-attach relay queue', async () => {
    const grant = makeGrant('write', 'terminal-bytes-v1')
    const fake = fakeShell([grant])
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const bridge: DesktopShell = {
      ...fake.bridge,
      streamAttachProof: async (request) => {
        await held
        return fake.bridge.streamAttachProof!(request)
      },
    }
    const frames: DevStreamFrame[] = []
    const socket = createDesktopStreamTransport({ bridge })!.connect(grant, {
      onFrame: (frame) => frames.push(frame),
      onClose: () => {},
    })
    for (let index = 0; index < 4097; index += 1)
      socket.send({ type: 'input', sequence: '0', generation: 4, bytes: new Uint8Array() })
    expect(socket.open).toBe(false)
    expect(frames).toContainEqual({
      type: 'error',
      error: expect.objectContaining({ code: 'backpressure' }),
    })
    release()
    await Bun.sleep(0)
    expect(socket.bufferedAmount).toBe(0)
  })

  test('local listeners are removed even when native close never resolves', async () => {
    const grant = makeGrant('read')
    const fake = fakeShell([grant])
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const bridge: DesktopShell = {
      ...fake.bridge,
      invoke: (async (command, args) => {
        if (command === 'desktop_file_stream_close') await held
        return fake.bridge.invoke(command, args)
      }) as DesktopShell['invoke'],
    }
    const socket = createDesktopStreamTransport({ bridge })!.connect(grant, {
      onFrame: () => {},
      onClose: () => {},
    })
    await Bun.sleep(0)
    expect(fake.listenerCount()).toBe(1)
    socket.close(1000, 'view disposed')
    const listenerCountBeforeHostReply = fake.listenerCount()
    release()
    await Bun.sleep(0)
    expect(listenerCountBeforeHostReply).toBe(0)
  })
})

describe('shared relay subscription', () => {
  test('concurrent streams share one event subscription and each gets only its own frames', async () => {
    const grants = [1, 2, 3].map((n) => ({
      ...makeGrant('read'),
      grantId: `00000000-0000-4000-8000-00000000fe0${n}`,
    }))
    const fake = fakeShell(grants)
    let listenCalls = 0
    const bridge: DesktopShell = {
      ...fake.bridge,
      listen: (async (event, handler) => {
        listenCalls += 1
        return fake.bridge.listen(event, handler)
      }) as DesktopShell['listen'],
    }
    const transport = createDesktopStreamTransport({ bridge })!
    const received = grants.map(() => [] as DevStreamFrame[])
    const sockets = grants.map((grant, index) =>
      transport.connect(grant, {
        onFrame: (frame) => received[index]!.push(frame),
        onClose: () => {},
      })
    )
    await Bun.sleep(0)
    await Bun.sleep(0)
    // One event source for all three, not one each.
    expect(listenCalls).toBe(1)
    expect(fake.listenerCount()).toBe(1)
    for (const [index, grant] of grants.entries()) {
      fake.publishRelayFrame(grant.grantId, {
        type: 'data',
        sequence: '0',
        bytes: toBase64(new Uint8Array([index + 1])),
      })
    }
    for (const [index, frames] of received.entries()) {
      const data = frames.filter((frame) => frame.type === 'data')
      expect(data).toHaveLength(1)
      expect(data[0]!.type === 'data' && [...data[0]!.bytes]).toEqual([index + 1])
    }
    // The subscription outlives a closed stream while others still use it…
    sockets[0]!.close(1000, 'done')
    sockets[1]!.close(1000, 'done')
    expect(fake.listenerCount()).toBe(1)
    fake.publishRelayFrame(grants[0]!.grantId, {
      type: 'data',
      sequence: '1',
      bytes: toBase64(new Uint8Array([9])),
    })
    expect(received[0]!.filter((frame) => frame.type === 'data')).toHaveLength(1)
    // …and goes away with the last one; a later stream opens a fresh one.
    sockets[2]!.close(1000, 'done')
    expect(fake.listenerCount()).toBe(0)
    const later = { ...makeGrant('read'), grantId: '00000000-0000-4000-8000-00000000fe09' }
    grants.push(later)
    transport.connect(later, { onFrame: () => {}, onClose: () => {} })
    await Bun.sleep(0)
    expect(listenCalls).toBe(2)
    expect(fake.listenerCount()).toBe(1)
  })

  test('a refused subscription is not kept for the next stream', async () => {
    const grant = makeGrant('read')
    const grants = [grant]
    const fake = fakeShell(grants)
    let refuse = true
    const bridge: DesktopShell = {
      ...fake.bridge,
      listen: (async (event, handler) => {
        if (refuse) throw new Error('event channel refused')
        return fake.bridge.listen(event, handler)
      }) as DesktopShell['listen'],
    }
    const transport = createDesktopStreamTransport({ bridge })!
    const errors: string[] = []
    transport.connect(grant, {
      onFrame: (frame) => {
        if (frame.type === 'error') errors.push(frame.error.code)
      },
      onClose: () => {},
    })
    await Bun.sleep(0)
    await Bun.sleep(0)
    expect(errors).toEqual(['capability_unavailable'])
    refuse = false
    const next = { ...makeGrant('read'), grantId: '00000000-0000-4000-8000-00000000fe0a' }
    grants.push(next)
    transport.connect(next, { onFrame: () => {}, onClose: () => {} })
    await Bun.sleep(0)
    expect(fake.listenerCount()).toBe(1)
  })
})

async function refusedWith(code: string) {
  const grant = makeGrant('read')
  const fake = fakeShell([grant])
  const bridge: DesktopShell = {
    ...fake.bridge,
    invoke: (async (command, args) => {
      if (command === 'desktop_file_stream_frame')
        return { status: 'refused', code, message: 'refused' }
      return fake.bridge.invoke(command, args)
    }) as DesktopShell['invoke'],
  }
  const errors: DevStreamFrame[] = []
  const socket = createDesktopStreamTransport({ bridge })!.connect(grant, {
    onFrame: (frame) => {
      if (frame.type === 'error') errors.push(frame)
    },
    onClose: () => {},
  })
  await Bun.sleep(0)
  await Bun.sleep(0)
  socket.send({ type: 'ack', throughSequence: '0', availableCreditBytes: 1 })
  await Bun.sleep(5)
  return errors[0]?.type === 'error' ? errors[0].error : undefined
}

describe('relay frame refusals', () => {
  test('a frame refused because the relay session is gone is retryable', async () => {
    expect(await refusedWith('not_found')).toMatchObject({
      code: 'token_expired',
      retryable: true,
    })
    expect(await refusedWith('token_expired')).toMatchObject({ retryable: true })
  })

  test('any other refusal still ends the stream', async () => {
    expect(await refusedWith('identity_mismatch')).toMatchObject({
      code: 'invalid_state',
      retryable: false,
    })
  })
})

describe('desktop relay control frames', () => {
  test('preserves authenticated heartbeat and resync frames', () => {
    for (const frame of [
      { type: 'heartbeat', observedAt: '2026-09-27T18:00:00.000Z', throughSequence: '0' },
      { type: 'resync', reason: 'checkpoint_required', checkpointSequence: '7' },
    ] as const) {
      expect(fromRelayFrame(frame as RelayFrame)).toEqual(frame)
    }
  })

  test('rejects malformed controls rather than renewing liveness from them', () => {
    for (const frame of [
      { type: 'heartbeat', observedAt: 'yesterday', throughSequence: '0' },
      { type: 'heartbeat', observedAt: '2026-09-27T18:00:00.000Z', throughSequence: '01' },
      {
        type: 'heartbeat',
        observedAt: '2026-09-27T18:00:00.000Z',
        throughSequence: '0',
        extra: true,
      },
      { type: 'resync', reason: 'bogus', checkpointSequence: '7' },
      { type: 'resync', reason: 'sequence_gap', checkpointSequence: '-1' },
    ]) {
      expect(() => fromRelayFrame(frame as RelayFrame)).toThrow()
    }
  })
})

test('signed terminal relay delivers controls and retires malformed or closed listeners', async () => {
  const grant = makeGrant('read', 'terminal-bytes-v1')
  const fake = fakeShell([grant])
  const frames: DevStreamFrame[] = []
  const closes: unknown[] = []
  const socket = createDesktopStreamTransport({ bridge: fake.bridge })!.connect(grant, {
    onFrame: (frame) => frames.push(frame),
    onClose: (code, reason) => closes.push({ code, reason }),
  })
  await Bun.sleep(0)
  const heartbeat = {
    type: 'heartbeat',
    observedAt: '2026-09-27T18:00:00.000Z',
    throughSequence: '0',
  }
  const resync = { type: 'resync', reason: 'sequence_gap', checkpointSequence: '7' }
  fake.publishRelayFrame(grant.grantId, heartbeat)
  fake.publishRelayFrame(grant.grantId, resync)
  expect(frames.slice(-2)).toEqual([heartbeat, resync])
  fake.publishRelayFrame(grant.grantId, { ...heartbeat, throughSequence: '01' })
  expect(closes).toHaveLength(1)
  expect(frames.at(-1)).toMatchObject({ type: 'error', error: { code: 'invalid_state' } })
  const delivered = frames.length
  fake.publishRelayFrame(grant.grantId, heartbeat)
  expect(frames).toHaveLength(delivered)
  await Bun.sleep(0)
  expect(fake.listenerCount()).toBe(0)
  socket.close(1000, 'test complete')
})

test('input for a stream the relay no longer holds asks for a new attach instead of ending the pane', async () => {
  const grant = makeGrant('write', 'terminal-bytes-v1')
  const fake = fakeShell([grant])
  const frames: DevStreamFrame[] = []
  const socket = createDesktopStreamTransport({ bridge: fake.bridge })!.connect(grant, {
    onFrame: (frame) => frames.push(frame),
    onClose: () => {},
  })
  await Bun.sleep(0)
  // The relay reclaimed the stream (its window ran out) while the pane sat idle.
  await fake.bridge.invoke('desktop_file_stream_close', { streamId: grant.grantId })
  socket.send({
    type: 'input',
    sequence: '0',
    generation: grant.resource.generation,
    bytes: new TextEncoder().encode('ls\n'),
  })
  await Bun.sleep(0)
  await Bun.sleep(0)
  expect(frames.at(-1)).toEqual({
    type: 'error',
    error: {
      code: 'token_expired',
      retryable: true,
      message: 'the relay no longer holds this stream',
    },
  })
})
