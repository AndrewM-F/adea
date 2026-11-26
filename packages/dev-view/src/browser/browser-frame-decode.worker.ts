/*
 * Decodes the browser pane's video frames off the main thread. One message in (the encoded frame,
 * transferred), one out (the decoded ImageBitmap, transferred back). WebKit decodes a
 * `createImageBitmap(blob)` on the calling thread, so on the macOS window this keeps a 2x JPEG's
 * decode out of the pane's input and paint work. The canvas stays on the main thread: exports and
 * the pick outline read it there.
 */
import type { FrameDecodeReply, FrameDecodeRequest } from './browser-frame-decoder'

const postMessage = (self as unknown as Worker).postMessage.bind(self)

self.addEventListener('message', (event: MessageEvent<FrameDecodeRequest>) => {
  const request = event.data
  createImageBitmap(new Blob([request.bytes], request.type ? { type: request.type } : undefined))
    .then((bitmap) => {
      const reply: FrameDecodeReply = { id: request.id, bitmap }
      postMessage(reply, [bitmap])
    })
    .catch(() => {
      const reply: FrameDecodeReply = { id: request.id }
      postMessage(reply)
    })
})
