// The browser viewport's stream lifecycle: a closed or failed screencast never leaves a frozen
// page marked live, and the input stream is retired with it.
import { describe, expect, test } from 'bun:test'
import type { DevStreamFrame, DevStreamGrant } from '@adea-ai/types/dev-runtime'
import { encodeCbor } from '@adea-ai/types/dev-runtime-browser'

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

type Attach = Parameters<typeof connectBrowserViewportStream>[0]['attach']

const granting: Attach = async (operation) =>
  grant(operation === 'dev.browser.attach' ? 'read' : 'write')

function harness(options: { attach?: Attach; retryDelaysMs?: readonly number[] } = {}) {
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
  const delays: number[] = []
  const stream = connectBrowserViewportStream({
    laneId: 'lane-1',
    generation: 1,
    streams,
    attach: options.attach ?? granting,
    draw: async () => true,
    setState: (state) => states.push(state),
    schedule: (run, ms) => {
      scheduled.push(run)
      delays.push(ms)
    },
    ...(options.retryDelaysMs ? { retryDelaysMs: options.retryDelaysMs } : {}),
  })
  // The latest attempt's sockets: a retry opens a fresh pair.
  const reader = () => sockets.findLast((entry) => entry.direction === 'read')!
  const writer = () => sockets.findLast((entry) => entry.direction === 'write')!
  /** Runs the timers scheduled so far (the blank-page timer and any retry), oldest first. */
  const runScheduled = async () => {
    for (const run of scheduled.splice(0)) run()
    await settle()
  }
  return { stream, states, scheduled, delays, sockets, settle, reader, writer, runScheduled }
}

/** A refused reply, as executeDevUtilityCommand rejects with it. */
const refused = (code: string, retryable: boolean) => ({
  ok: false,
  error: { code, retryable, message: code },
})
/** A control message the lane sends on the read stream. */
const control = (message: Record<string, unknown>) =>
  ({ type: 'data', sequence: '1', bytes: encodeCbor(message) }) as unknown as DevStreamFrame
const incompatible = {
  type: 'close',
  code: 'incompatible',
  reason: 'browser screencast unavailable',
} as unknown as DevStreamFrame

const video = { type: 'video', sequence: '1', width: 10, height: 10, bytes: new Uint8Array([1]) }
const close = { type: 'close', code: 'normal', reason: 'lane closed' } as unknown as DevStreamFrame

describe('browser viewport stream', () => {
  test('a lane closed before the first frame shows the view unavailable, not a blank page', async () => {
    const h = harness()
    await h.settle()
    h.reader().handlers.onFrame(close)
    // The blank-page timer fires afterwards and changes nothing.
    for (const run of h.scheduled) run()
    expect(h.states.at(-1)).toBe('unavailable')
    expect(h.states).not.toContain('blank')
    expect(h.writer().socket.closed).toBe(true)
  })

  test('a stream the starting host ends before its first frame is retried until the page is live', async () => {
    // The late-ready race: the pane attaches while the browser host is still starting, the host
    // ends the stream before any frame, and the pane must keep opening the page rather than say it
    // is not available on this device until Dev view is reopened.
    const h = harness()
    await h.settle()
    const first = h.reader()
    first.handlers.onFrame(incompatible)
    expect(h.states).not.toContain('unavailable')
    // Still opening the page: the view's state has not moved off connecting.
    expect(h.states).toEqual([])
    expect(h.writer().socket.closed).toBe(true)
    await h.runScheduled()
    expect(h.reader()).not.toBe(first)
    h.reader().handlers.onFrame(video as unknown as VideoFrame)
    await h.settle()
    expect(h.states.at(-1)).toBe('live')
    expect(h.states).not.toContain('unavailable')
    // A late close from the first attempt changes nothing.
    first.handlers.onClose(1006, 'gone')
    expect(h.states.at(-1)).toBe('live')
  })

  test('a refusal while the host starts is retried with growing delays', async () => {
    let refusals = 2
    const h = harness({
      retryDelaysMs: [100, 200, 400],
      attach: async (operation) => {
        if (operation === 'dev.browser.attach' && refusals-- > 0)
          throw refused('capability_unavailable', true)
        return granting(operation, {})
      },
    })
    await h.settle()
    expect(h.states).toEqual([])
    await h.runScheduled()
    await h.runScheduled()
    expect(h.delays.slice(0, 2)).toEqual([100, 200])
    h.reader().handlers.onFrame(video as unknown as VideoFrame)
    await h.settle()
    expect(h.states.at(-1)).toBe('live')
    expect(h.states).not.toContain('unavailable')
  })

  test('says unavailable once the bounded retries run out', async () => {
    const h = harness({
      retryDelaysMs: [100, 200],
      attach: async () => {
        throw refused('capability_unavailable', true)
      },
    })
    await h.settle()
    await h.runScheduled()
    await h.runScheduled()
    expect(h.states.at(-1)).toBe('unavailable')
    expect(h.scheduled).toHaveLength(0)
  })

  test('a definitive refusal says unavailable at once, without retrying', async () => {
    const h = harness({
      attach: async () => {
        throw refused('unsupported_capability', false)
      },
    })
    await h.settle()
    expect(h.states.at(-1)).toBe('unavailable')
    expect(h.scheduled).toHaveLength(0)
  })

  test('a failed browser download is not retried', async () => {
    const h = harness()
    await h.settle()
    h.reader().handlers.onFrame({
      type: 'data',
      sequence: '1',
      bytes: encodeCbor({ kind: 'install', phase: 'failed', percent: 0 }),
    } as unknown as DevStreamFrame)
    h.reader().handlers.onFrame(incompatible)
    expect(h.states.at(-1)).toBe('unavailable')
    const readers = h.sockets.filter((entry) => entry.direction === 'read').length
    await h.runScheduled()
    expect(h.sockets.filter((entry) => entry.direction === 'read')).toHaveLength(readers)
  })

  test('keeps opening the page while the host starts its browser, then shows a blank lane', async () => {
    // A lane resting after idleness (or opened for the first time) takes a while to get its
    // browser back: the view stays on "Opening the page…" rather than offering a blank page.
    const h = harness()
    await h.settle()
    h.reader().handlers.onFrame(control({ kind: 'opening' }))
    await h.runScheduled()
    expect(h.states).toEqual([])
    h.reader().handlers.onFrame(control({ kind: 'opened' }))
    await h.runScheduled()
    expect(h.states).toEqual(['blank'])
  })

  test('disposing the view cancels a pending retry', async () => {
    const h = harness()
    await h.settle()
    h.reader().handlers.onFrame(incompatible)
    h.stream.dispose()
    const count = h.sockets.length
    await h.runScheduled()
    expect(h.sockets).toHaveLength(count)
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
