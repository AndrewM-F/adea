/*
 * The browser viewport's two lane streams (ADR 0006): the screencast it reads and the input
 * stream it writes. Kept apart from the canvas so the lifecycle is testable: a typed close or
 * error frame, or the transport closing, ends the live page. The input stream is retired with it,
 * so clicks never go to a page the person can no longer see.
 */
import type { DevStreamFrame, DevStreamGrant } from '@adea-ai/types/dev-runtime'
import { decodeCbor, encodeCbor } from '@adea-ai/types/dev-runtime-browser'

import type { DevStreamTransport, DevStreamTransportSocket } from '../platform'

export type BrowserViewportAttach = (
  operation: 'dev.browser.attach' | 'dev.browser.input',
  body: Record<string, unknown>
) => Promise<DevStreamGrant>

export type ViewportState = 'connecting' | 'live' | 'blank' | 'disconnected' | 'unavailable'

export type VideoFrame = Extract<DevStreamFrame, { type: 'video' }>

/**
 * A control message the lane sends on the read stream (a `data` frame of canonical CBOR): the
 * page's cursor, a popup to draw, copied text, a first-use browser download's progress.
 */
export type ViewportControl = Readonly<Record<string, unknown> & { kind: string }>

/** A control frame's message, or undefined when it is not one. */
export function controlMessage(bytes: Uint8Array): ViewportControl | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > 128 * 1024) return undefined
  try {
    const value = decodeCbor(bytes).value
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const kind = (value as { kind?: unknown }).kind
    return typeof kind === 'string' ? (value as ViewportControl) : undefined
  } catch {
    return undefined
  }
}

/** How long a lane may send no frame before the pane shows its blank page. */
const BLANK_AFTER_MS = 1500

export type BrowserViewportStream = Readonly<{
  /** Sends one input event; dropped once the view is not usable. */
  send(value: Record<string, unknown>): void
  dispose(): void
}>

function streamEndReason(frame: DevStreamFrame): string {
  const record = frame as { code?: unknown; reason?: unknown; message?: unknown }
  const detail = record.reason ?? record.message
  return [record.code, detail].filter((part) => typeof part === 'string').join(': ') || frame.type
}

/** A frame's image type from its leading bytes; the screencast sends JPEG or PNG. */
export function frameImageType(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return 'image/png'
  if (bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50)
    return 'image/webp'
  return undefined
}

/** The write cursor a grant starts at; a grant without one starts at zero. */
function inputOffset(fromSequence: string | undefined): bigint {
  try {
    return fromSequence && /^\d+$/.test(fromSequence) ? BigInt(fromSequence) : 0n
  } catch {
    return 0n
  }
}

export function connectBrowserViewportStream(options: {
  laneId: string
  generation: number
  streams: DevStreamTransport
  attach: BrowserViewportAttach
  /** Draws one frame; resolves true once it is on screen. */
  draw: (frame: VideoFrame) => Promise<boolean>
  setState: (state: ViewportState) => void
  /** The lane's control messages, in the order they came. */
  onControl?: (message: ViewportControl) => void
  schedule?: (run: () => void, ms: number) => unknown
}): BrowserViewportStream {
  const schedule = options.schedule ?? ((run, ms) => setTimeout(run, ms))
  let state: ViewportState = 'connecting'
  let ended = false
  let read: DevStreamTransportSocket | undefined
  let write: DevStreamTransportSocket | undefined
  // The write grant sequences input by byte offset (the shell's inbound validator): the first
  // chunk lands on the grant's `fromSequence` and each later one where the last one ended. An
  // event counter here closed the stream on the first click, so the page took no input.
  let input: { generation: number; offset: bigint } | undefined
  let drawing = Promise.resolve()
  const body = { browserLaneId: options.laneId, expectedGeneration: options.generation }

  const set = (next: ViewportState) => {
    state = next
    options.setState(next)
  }

  const retireInput = () => {
    input = undefined
    const socket = write
    write = undefined
    socket?.close(1000, 'browser viewport closed')
  }

  /** The screencast ended: the page on screen is stale, so it and its input go. */
  const lose = (next: 'disconnected' | 'unavailable') => {
    if (ended) return
    ended = true
    retireInput()
    const socket = read
    read = undefined
    if (socket?.open) socket.close(1000, 'browser viewport closed')
    set(next)
  }

  const draw = (frame: VideoFrame, grant: DevStreamGrant) => {
    drawing = drawing.then(async () => {
      if (ended) return
      let shown = false
      try {
        shown = await options.draw(frame)
      } catch {
        // A frame that does not decode is skipped; the next keyframe repaints the page.
      }
      if (ended) return
      if (shown) set('live')
      // Credit back: the lane sends the next frame once this one is drawn.
      if (read?.open)
        read.send({
          type: 'ack',
          throughSequence: frame.sequence,
          availableCreditBytes: grant.maxFrameBytes,
        })
    })
  }

  // Before any frame, a stream that cannot open is an unavailable view; after one, a lost page.
  const lost = () => lose(state === 'live' ? 'disconnected' : 'unavailable')

  void options
    .attach('dev.browser.attach', { ...body, direction: 'read' })
    .then((grant) => {
      if (ended) return
      read = options.streams.connect(grant, {
        onFrame: (frame) => {
          if (frame.type === 'video') draw(frame, grant)
          else if (frame.type === 'data') {
            const message = controlMessage(frame.bytes)
            if (message) options.onControl?.(message)
          } else if (frame.type === 'close' || frame.type === 'error') lost()
        },
        onClose: () => lost(),
      })
      // A lane with nothing loaded sends no frames: show the blank page, not a spinner.
      schedule(() => {
        if (!ended && state === 'connecting') set('blank')
      }, BLANK_AFTER_MS)
    })
    .catch(() => lose('unavailable'))

  void options
    .attach('dev.browser.input', { ...body, direction: 'write' })
    .then((grant) => {
      if (ended) return
      const socket = options.streams.connect(grant, {
        onFrame: (frame) => {
          if ((frame.type === 'close' || frame.type === 'error') && write === socket) {
            // A refused input stream left the page silently unclickable; say why.
            console.warn(`[dev-browser] page input stream ended: ${streamEndReason(frame)}`)
            retireInput()
          }
        },
        onClose: () => {
          if (write === socket) retireInput()
        },
      })
      write = socket
      input = { generation: options.generation, offset: inputOffset(grant.fromSequence) }
    })
    .catch((error: unknown) => {
      // Without an input stream the page still shows; it just does not take clicks.
      console.warn('[dev-browser] page input stream unavailable', error)
    })

  return {
    send(value) {
      if (ended || !input || !write?.open) return
      const bytes = encodeCbor(value)
      write.send({
        type: 'input',
        sequence: input.offset.toString(10),
        generation: input.generation,
        bytes,
      })
      input.offset += BigInt(bytes.byteLength)
    },
    dispose() {
      ended = true
      retireInput()
      read?.close(1000, 'browser viewport closed')
      read = undefined
    },
  }
}
