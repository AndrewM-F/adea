/*
 * Frame decoding for the browser pane: in a worker when the platform allows one
 * (browser-frame-decode.worker.ts), on the main thread otherwise. A worker that fails or does not
 * answer in time is retired and the pane keeps decoding on the main thread.
 */
import { frameImageType } from './browser-viewport-stream'

export type FrameDecodeRequest = Readonly<{ id: number; bytes: ArrayBuffer; type?: string }>
export type FrameDecodeReply = Readonly<{ id: number; bitmap?: ImageBitmap }>

export type FrameDecodeWorker = Readonly<{
  post(request: FrameDecodeRequest, transfer: Transferable[]): void
  onReply(handler: (reply: FrameDecodeReply) => void): void
  onError(handler: () => void): void
  terminate(): void
}>

export type FrameDecoder = Readonly<{
  decode(bytes: Uint8Array): Promise<ImageBitmap>
  dispose(): void
}>

/** A decode the worker has not answered by then falls back to the main thread. */
const WORKER_TIMEOUT_MS = 2000

function defaultWorker(): FrameDecodeWorker | undefined {
  if (typeof Worker === 'undefined' || typeof createImageBitmap === 'undefined') return undefined
  try {
    const worker = new Worker(new URL('./browser-frame-decode.worker.ts', import.meta.url), {
      type: 'module',
    })
    return {
      post: (request, transfer) => worker.postMessage(request, transfer),
      onReply: (handler) =>
        worker.addEventListener('message', (event: MessageEvent<FrameDecodeReply>) =>
          handler(event.data)
        ),
      onError: (handler) =>
        worker.addEventListener('error', (event: ErrorEvent) => {
          event.preventDefault()
          handler()
        }),
      terminate: () => worker.terminate(),
    }
  } catch {
    // CSP or a platform without module workers: the main thread decodes.
    return undefined
  }
}

const decodeHere = (bytes: Uint8Array) => {
  const type = frameImageType(bytes)
  return createImageBitmap(new Blob([bytes as BlobPart], type ? { type } : undefined))
}

export function createFrameDecoder(
  options: { spawnWorker?: () => FrameDecodeWorker | undefined } = {}
): FrameDecoder {
  let worker = (options.spawnWorker ?? defaultWorker)()
  let nextId = 1
  const waiting = new Map<
    number,
    { resolve: (bitmap: ImageBitmap) => void; reject: (error: Error) => void; bytes: Uint8Array }
  >()

  const retire = () => {
    worker?.terminate()
    worker = undefined
    for (const [id, call] of waiting) {
      waiting.delete(id)
      decodeHere(call.bytes).then(call.resolve, call.reject)
    }
  }
  worker?.onReply((reply) => {
    const call = waiting.get(reply.id)
    if (!call) {
      reply.bitmap?.close()
      return
    }
    waiting.delete(reply.id)
    if (reply.bitmap) call.resolve(reply.bitmap)
    else call.reject(new Error('the frame did not decode'))
  })
  worker?.onError(retire)

  return {
    decode(bytes) {
      const current = worker
      if (!current) return decodeHere(bytes)
      const id = nextId++
      // The worker takes the frame's buffer; a view into a larger buffer is copied first.
      const owned =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? bytes
          : bytes.slice()
      const kept = owned.slice()
      return new Promise<ImageBitmap>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (waiting.has(id)) retire()
        }, WORKER_TIMEOUT_MS)
        waiting.set(id, {
          resolve: (bitmap) => {
            clearTimeout(timer)
            resolve(bitmap)
          },
          reject: (error) => {
            clearTimeout(timer)
            reject(error)
          },
          bytes: kept,
        })
        const type = frameImageType(owned)
        current.post({ id, bytes: owned.buffer as ArrayBuffer, ...(type ? { type } : {}) }, [
          owned.buffer as ArrayBuffer,
        ])
      })
    },
    dispose() {
      worker?.terminate()
      worker = undefined
      for (const call of waiting.values()) call.reject(new Error('the decoder was closed'))
      waiting.clear()
    },
  }
}
