// The browser viewport's stream lifecycle: a closed or failed screencast never leaves a frozen
// page marked live, and the input stream is retired with it.
import { describe, expect, test } from 'bun:test'
import type { DevStreamFrame, DevStreamGrant } from '@adea-ai/types/dev-runtime'

import type { DevStreamTransport, DevStreamTransportSocket } from '../src/platform'
import {
  connectBrowserViewportStream,
  frameImageType,
  type ViewportState,
  type VideoFrame,
} from '../src/browser/browser-viewport-stream'

type Handlers = Parameters<DevStreamTransport['connect']>[1]

function grant(direction: 'read' | 'write'): DevStreamGrant {
  return { grantId: direction, maxFrameBytes: 1024 } as unknown as DevStreamGrant
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function harness() {
  const sockets: {
    direction: string
    handlers: Handlers
    socket: DevStreamTransportSocket & { sent: unknown[]; closed: boolean }
  }[] = []
  const streams: DevStreamTransport = {
    connect(granted, handlers) {
      const socket = {
        sent: [] as unknown[],
        closed: false,
        get open() {
          return !this.closed
        },
        send(frame: unknown) {
          this.sent.push(frame)
        },
        close() {
          this.closed = true
        },
      }
      sockets.push({ direction: granted.grantId, handlers, socket })
      return socket as unknown as DevStreamTransportSocket
    },
  }
  const states: ViewportState[] = []
  const scheduled: (() => void)[] = []
  const stream = connectBrowserViewportStream({
    laneId: 'lane-1',
    generation: 1,
    streams,
    attach: async (operation) => grant(operation === 'dev.browser.attach' ? 'read' : 'write'),
    draw: async () => true,
    setState: (state) => states.push(state),
    schedule: (run) => scheduled.push(run),
  })
  const reader = () => sockets.find((entry) => entry.direction === 'read')!
  const writer = () => sockets.find((entry) => entry.direction === 'write')!
  return { stream, states, scheduled, settle, reader, writer }
}

const video = { type: 'video', sequence: '1', width: 10, height: 10, bytes: new Uint8Array([1]) }
const close = { type: 'close', code: 'normal', reason: 'lane closed' } as unknown as DevStreamFrame

describe('browser viewport stream', () => {
  test('a close before the first frame shows the view unavailable, not a blank page', async () => {
    const h = harness()
    await h.settle()
    h.reader().handlers.onFrame(close)
    // The blank-page timer fires afterwards and changes nothing.
    for (const run of h.scheduled) run()
    expect(h.states.at(-1)).toBe('unavailable')
    expect(h.states).not.toContain('blank')
    expect(h.writer().socket.closed).toBe(true)
  })

  test('a close after a frame marks the page disconnected and retires input', async () => {
    const h = harness()
    await h.settle()
    h.reader().handlers.onFrame(video as unknown as VideoFrame)
    await h.settle()
    expect(h.states.at(-1)).toBe('live')
    h.stream.send({ kind: 'click', x: 1, y: 1 })
    expect(h.writer().socket.sent).toHaveLength(1)

    h.reader().handlers.onFrame(close)
    expect(h.states.at(-1)).toBe('disconnected')
    expect(h.writer().socket.closed).toBe(true)
    h.stream.send({ kind: 'click', x: 1, y: 1 })
    expect(h.writer().socket.sent).toHaveLength(1)
    // A late frame cannot bring the stale page back.
    h.reader().handlers.onFrame(video as unknown as VideoFrame)
    await h.settle()
    expect(h.states.at(-1)).toBe('disconnected')
  })

  test('a transport error or close after a frame also disconnects', async () => {
    for (const end of ['error', 'transport'] as const) {
      const h = harness()
      await h.settle()
      h.reader().handlers.onFrame(video as unknown as VideoFrame)
      await h.settle()
      if (end === 'error')
        h.reader().handlers.onFrame({
          type: 'error',
          error: { code: 'invalid_state', message: 'x' },
        } as unknown as DevStreamFrame)
      else h.reader().handlers.onClose(1006, 'gone')
      expect(h.states.at(-1)).toBe('disconnected')
      expect(h.writer().socket.closed).toBe(true)
    }
  })

  test('a closed input stream stops sending but keeps the page', async () => {
    const h = harness()
    await h.settle()
    h.reader().handlers.onFrame(video as unknown as VideoFrame)
    await h.settle()
    h.writer().handlers.onClose(1006, 'gone')
    h.stream.send({ kind: 'click', x: 1, y: 1 })
    expect(h.writer().socket.sent).toHaveLength(0)
    expect(h.states.at(-1)).toBe('live')
  })

  test('input frames carry byte offsets from the grant cursor, as the write grant requires', async () => {
    const h = harness()
    await h.settle()
    h.stream.send({ kind: 'click', x: 1, y: 2 })
    h.stream.send({ kind: 'scroll', dx: 0, dy: 40, x: 1, y: 2 })
    h.stream.send({ kind: 'key', key: 'Enter' })
    const sent = h.writer().socket.sent as { sequence: string; bytes: Uint8Array }[]
    expect(sent).toHaveLength(3)
    let offset = 0
    for (const frame of sent) {
      expect(frame.sequence).toBe(String(offset))
      offset += frame.bytes.byteLength
    }
  })
})

describe('frame image type', () => {
  test('is read from the frame bytes', () => {
    expect(frameImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(frameImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d]))).toBe('image/png')
    expect(
      frameImageType(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))
    ).toBe('image/webp')
    expect(frameImageType(new Uint8Array([1, 2, 3]))).toBeUndefined()
  })
})
