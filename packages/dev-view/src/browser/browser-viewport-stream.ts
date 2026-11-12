/*
 * The browser viewport's two lane streams (ADR 0006): the screencast it reads and the input
 * stream it writes. Kept apart from the canvas so the lifecycle is testable: a typed close or
 * error frame, or the transport closing, ends the live page. The input stream is retired with it,
 * so clicks never go to a page the person can no longer see.
 */
import type { DevStreamFrame, DevStreamGrant } from '@adea-ai/types/dev-runtime'
import { encodeCbor } from '@adea-ai/types/dev-runtime-browser'

import type { DevStreamTransport, DevStreamTransportSocket } from '../platform'

export type BrowserViewportAttach = (
  operation: 'dev.browser.attach' | 'dev.browser.input',
  body: Record<string, unknown>
) => Promise<DevStreamGrant>

export type ViewportState = 'connecting' | 'live' | 'blank' | 'disconnected' | 'unavailable'

export type VideoFrame = Extract<DevStreamFrame, { type: 'video' }>

/** How long a lane may send no frame before the pane shows its blank page. */
const BLANK_AFTER_MS = 1500

export type BrowserViewportStream = Readonly<{
  /** Sends one input event; dropped once the view is not usable. */
  send(value: Record<string, unknown>): void
  dispose(): void
}>

export function connectBrowserViewportStream(options: {
  laneId: string
  generation: number
  streams: DevStreamTransport
  attach: BrowserViewportAttach
  /** Draws one frame; resolves true once it is on screen. */
  draw: (frame: VideoFrame) => Promise<boolean>
  setState: (state: ViewportState) => void
  schedule?: (run: () => void, ms: number) => unknown
}): BrowserViewportStream {
  const schedule = options.schedule ?? ((run, ms) => setTimeout(run, ms))
  let state: ViewportState = 'connecting'
  let ended = false
  let read: DevStreamTransportSocket | undefined
  let write: DevStreamTransportSocket | undefined
  let input: { generation: number; sequence: number } | undefined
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
          else if (frame.type === 'close' || frame.type === 'error') lost()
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
          if ((frame.type === 'close' || frame.type === 'error') && write === socket) retireInput()
        },
        onClose: () => {
          if (write === socket) retireInput()
        },
      })
      write = socket
      input = { generation: options.generation, sequence: 0 }
    })
    .catch(() => {
      // Without an input stream the page still shows; it just does not take clicks.
    })

  return {
    send(value) {
      if (ended || !input || !write?.open) return
      input.sequence += 1
      write.send({
        type: 'input',
        sequence: String(input.sequence),
        generation: input.generation,
        bytes: encodeCbor(value),
      })
    },
    dispose() {
      ended = true
      retireInput()
      read?.close(1000, 'browser viewport closed')
      read = undefined
    },
  }
}
