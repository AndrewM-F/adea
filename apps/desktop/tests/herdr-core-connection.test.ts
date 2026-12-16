// The framed Herdr Core connection against a scripted core: frames that follow a reply in the
// same read, frames for a channel nobody is opening, and the host mirror's first snapshot.
import { describe, expect, spyOn, test } from 'bun:test'

import { connectCore, type CoreTransport } from '../shell/src/herdr-core/connection'
import { createFrameDecoder, encodeFrame, FRAME_KIND } from '../shell/src/herdr-core/frames'
import { createCoreHost } from '../shell/src/herdr-core/host'
import pin from '../shell/src/herdr-core/pin.json' with { type: 'json' }
import { REQUIRED_METHODS, type CoreTerminal } from '../shell/src/herdr-core/types'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function terminal(address: string): CoreTerminal {
  return {
    address,
    argv: ['sh'],
    cols: 80,
    rows: 24,
    cwd: '/',
    created_ms: 1,
    keep: false,
    labels: {},
    reported: false,
    state: 'live',
    title: '',
    turn: 0,
  }
}

const reply = (id: number, result: unknown) =>
  encodeFrame(0, FRAME_KIND.data, encoder.encode(JSON.stringify({ jsonrpc: '2.0', id, result })))

const joined = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.byteLength
  }
  return out
}

/**
 * A core that answers `hello`, then hands every later request to `respond`, which returns the
 * bytes to send back in one read.
 */
function scriptedCore(respond: (message: { id: number; method: string }) => Uint8Array) {
  let onData: ((bytes: Uint8Array) => void) | undefined
  let framed = false
  const frames = createFrameDecoder()
  const send = (bytes: Uint8Array) => queueMicrotask(() => onData?.(bytes))
  const answer = (message: { id: number; method: string }) => {
    if (message.method === 'hello') {
      framed = true
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          core: { id: 'core-1', name: 'here' },
          features: ['framed', 'attach'],
          framed: true,
          generation: pin.generation,
          methods: [...REQUIRED_METHODS],
          version: pin.version,
        },
      })
      send(encoder.encode(`${body}\n`))
    } else send(respond(message))
  }
  const transport: CoreTransport = {
    write: (bytes) => {
      if (!framed) answer(JSON.parse(decoder.decode(bytes)))
      else
        for (const frame of frames(bytes))
          if (frame.channel === 0) answer(JSON.parse(decoder.decode(frame.payload)))
    },
    onData: (callback) => {
      onData = callback
    },
    onClose: () => {},
    close: () => {},
  }
  return { transport, push: (bytes: Uint8Array) => onData?.(bytes) }
}

/** Records every write the client makes from now on, so a test sees only the frames it caused. */
function recordWrites(transport: CoreTransport): Uint8Array[] {
  const writes: Uint8Array[] = []
  const write = transport.write
  transport.write = (bytes) => {
    writes.push(bytes)
    write(bytes)
  }
  return writes
}

/** Every credit frame the client wrote: its channel and the bytes it returned to the core. */
function creditsWritten(writes: readonly Uint8Array[]): { channel: number; bytes: number }[] {
  const decode = createFrameDecoder()
  return writes
    .flatMap((bytes) => decode(bytes))
    .filter((frame) => frame.kind === FRAME_KIND.credit)
    .map((frame) => ({
      channel: frame.channel,
      bytes: new DataView(frame.payload.buffer, frame.payload.byteOffset).getUint32(0, true),
    }))
}

describe('the frame decoder', () => {
  test('a large frame split over many reads is copied once, not once per read', () => {
    const payload = new Uint8Array(4 * 1024 * 1024).fill(7)
    const frame = encodeFrame(3, FRAME_KIND.data, payload)
    const decode = createFrameDecoder()
    const set = spyOn(Uint8Array.prototype, 'set')
    let frames: ReturnType<typeof decode> = []
    let copied = 0
    try {
      for (let at = 0; at < frame.byteLength; at += 16 * 1024)
        frames = [...frames, ...decode(frame.subarray(at, at + 16 * 1024))]
      copied = set.mock.calls.reduce(
        (total, call) => total + (call[0] as ArrayLike<number>).length,
        0
      )
    } finally {
      set.mockRestore()
    }
    expect(frames).toHaveLength(1)
    expect(frames[0]!.payload.byteLength).toBe(payload.byteLength)
    // Before: every read copied everything held so far (about 256 x 2 MiB on average).
    expect(copied).toBeLessThan(3 * frame.byteLength)
  })
})

describe('a framed Herdr Core connection', () => {
  test('machine exec keeps its execution budget while ordinary calls still time out', async () => {
    let execId: number | undefined
    const fake = scriptedCore(({ id, method }) => {
      if (method === 'machine.exec') execId = id
      return new Uint8Array()
    })
    const conn = await connectCore({
      transport: fake.transport,
      pinnedVersion: pin.version,
      requestTimeoutMs: 50,
    })
    const run = conn.request('machine.exec', { timeout: 600 }).catch((error: unknown) => error)
    try {
      await expect(conn.request('machine.list')).rejects.toMatchObject({ kind: 'timeout' })
      expect(execId).toBeDefined()
      fake.push(reply(execId!, { code: 0 }))
      await expect(run).resolves.toEqual({ code: 0 })
    } finally {
      conn.close()
    }
  })

  test('output that follows the attach reply in the same read reaches the stream', async () => {
    const core = scriptedCore((message) =>
      joined(
        reply(message.id, { channel: 9, terminal: terminal('t1') }),
        encodeFrame(9, FRAME_KIND.data, encoder.encode('first paint'))
      )
    )
    const connection = await connectCore({ transport: core.transport, pinnedVersion: pin.version })
    const seen: string[] = []
    await connection.attach(
      { terminal: 't1', cols: 80, rows: 24 },
      { onData: (bytes) => seen.push(decoder.decode(bytes)), onClose: () => {} }
    )
    expect(seen).toEqual(['first paint'])
  })

  test('frames for a channel nobody is opening are dropped, not kept for a later stream', async () => {
    const core = scriptedCore((message) =>
      reply(message.id, { channel: 9, terminal: terminal('t1') })
    )
    const connection = await connectCore({ transport: core.transport, pinnedVersion: pin.version })
    // Output for a stream that already ended (or an attach that timed out) keeps arriving.
    for (let index = 0; index < 100; index += 1)
      core.push(encodeFrame(9, FRAME_KIND.data, encoder.encode(`stale ${index}`)))
    const seen: string[] = []
    await connection.attach(
      { terminal: 't1', cols: 80, rows: 24 },
      { onData: (bytes) => seen.push(decoder.decode(bytes)), onClose: () => {} }
    )
    expect(seen).toEqual([])
  })

  test('a viewer without manual credit is credited with each chunk it receives', async () => {
    const core = scriptedCore((message) =>
      reply(message.id, { channel: 9, terminal: terminal('t1') })
    )
    const connection = await connectCore({ transport: core.transport, pinnedVersion: pin.version })
    const writes = recordWrites(core.transport)
    await connection.attach(
      { terminal: 't1', cols: 80, rows: 24 },
      { onData: () => undefined, onClose: () => undefined }
    )
    core.push(encodeFrame(9, FRAME_KIND.data, encoder.encode('output')))
    expect(creditsWritten(writes)).toEqual([{ channel: 9, bytes: 6 }])
  })

  test('a manual-credit viewer returns credit only when its owner does, never on receipt', async () => {
    const core = scriptedCore((message) =>
      reply(message.id, { channel: 9, terminal: terminal('t1') })
    )
    const connection = await connectCore({ transport: core.transport, pinnedVersion: pin.version })
    const writes = recordWrites(core.transport)
    const { stream } = await connection.attach(
      { terminal: 't1', cols: 80, rows: 24 },
      { onData: () => undefined, onClose: () => undefined, manualCredit: true }
    )
    core.push(encodeFrame(9, FRAME_KIND.data, encoder.encode('output')))
    expect(creditsWritten(writes)).toEqual([])
    stream.credit(6)
    expect(creditsWritten(writes)).toEqual([{ channel: 9, bytes: 6 }])
  })

  test('credit for a stream that already ended is not sent to the core', async () => {
    const core = scriptedCore((message) =>
      reply(message.id, { channel: 9, terminal: terminal('t1') })
    )
    const connection = await connectCore({ transport: core.transport, pinnedVersion: pin.version })
    const writes = recordWrites(core.transport)
    const closes: string[] = []
    const { stream } = await connection.attach(
      { terminal: 't1', cols: 80, rows: 24 },
      {
        onData: () => undefined,
        onClose: (close) => closes.push(close.reason),
        manualCredit: true,
      }
    )
    stream.credit(4096)
    expect(creditsWritten(writes)).toEqual([{ channel: 9, bytes: 4096 }])
    core.push(encodeFrame(9, FRAME_KIND.close, encoder.encode('{"reason":"exited"}')))
    expect(closes).toEqual(['exited'])
    // A credit that races the close has no channel left to pay: nothing is written for it.
    stream.credit(4096)
    expect(creditsWritten(writes)).toEqual([{ channel: 9, bytes: 4096 }])
  })

  test('the host keeps an event that arrives right behind the subscribe snapshot', async () => {
    const core = scriptedCore((message) => {
      if (message.method !== 'events.subscribe') return reply(message.id, {})
      const event = {
        method: 'event',
        params: { type: 'created', terminal: 't2', seq: 11, data: terminal('t2') },
      }
      return joined(
        reply(message.id, { channel: 5, seq: 10, terminals: [terminal('t1')] }),
        encodeFrame(5, FRAME_KIND.data, encoder.encode(`${JSON.stringify(event)}\n`))
      )
    })
    const host = createCoreHost({
      open: () => connectCore({ transport: core.transport, pinnedVersion: pin.version }),
    })
    try {
      await host.ready
      expect([...host.terminals().keys()].toSorted()).toEqual(['t1', 't2'])
    } finally {
      host.close()
    }
  })
})
