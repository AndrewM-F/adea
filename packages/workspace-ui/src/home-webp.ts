import { muxAnimatedWebp, type WebpFrame } from './home-webp-mux'

/**
 * Converts a Home background upload to WebP on this device. Pictures become a
 * still WebP; GIFs and videos become a looping animated WebP.
 *
 * The webview decodes (an image element, `ImageDecoder` for GIF frames, a video
 * element for clips) and libwebp, compiled to wasm (`@jsquash/webp`), encodes
 * each frame; `muxAnimatedWebp` joins the frames. Nothing leaves the device,
 * and no native encoder or ffmpeg is needed. Output is WebP only, never AVIF.
 */

export const HOME_UPLOAD_ACCEPT = 'image/*,video/mp4,video/quicktime,video/webm,.mov'

/** The longest edge of the converted background, in pixels. */
const HOME_UPLOAD_MAX_EDGE = 1280
/** Clips are cut to this many seconds. */
const HOME_UPLOAD_MAX_SECONDS = 12
/** Frames per second sampled from a video. */
const HOME_UPLOAD_FPS = 12
/** At most this many frames from any source. */
const HOME_UPLOAD_MAX_FRAMES = HOME_UPLOAD_MAX_SECONDS * HOME_UPLOAD_FPS
/** Converted files larger than this are refused, so Home stays light to paint. */
const HOME_UPLOAD_MAX_BYTES = 16 * 1024 * 1024
/** Inputs larger than this are refused before decoding. */
const HOME_UPLOAD_MAX_INPUT_BYTES = 250 * 1024 * 1024

const QUALITY = 72

class HomeConvertError extends Error {}

export type HomeUploadKind = 'image' | 'gif' | 'video'

export function homeUploadKind(file: Pick<File, 'type' | 'name'>): HomeUploadKind | undefined {
  const type = file.type.toLowerCase()
  const name = file.name.toLowerCase()
  if (type === 'image/gif' || name.endsWith('.gif')) return 'gif'
  if (type.startsWith('image/')) return 'image'
  if (type.startsWith('video/') || /\.(mp4|m4v|mov|webm)$/.test(name)) return 'video'
  return undefined
}

/** Fits `width` x `height` inside the maximum edge, keeping the aspect ratio. */
export function fitHomeUploadSize(
  width: number,
  height: number
): { width: number; height: number } {
  const scale = Math.min(1, HOME_UPLOAD_MAX_EDGE / Math.max(width, height))
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

type Progress = (fraction: number) => void

function canvasFor(width: number, height: number) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new HomeConvertError('No canvas')
  return { canvas, context }
}

let encoder: Promise<(data: ImageData) => Promise<ArrayBuffer>> | undefined
function loadEncoder() {
  encoder ??= import('@jsquash/webp/encode').then(
    (module) => (data: ImageData) => module.default(data, { quality: QUALITY })
  )
  return encoder
}

async function encodeStill(
  source: CanvasImageSource,
  width: number,
  height: number
): Promise<Uint8Array> {
  const { context } = canvasFor(width, height)
  context.drawImage(source, 0, 0, width, height)
  const encode = await loadEncoder()
  return new Uint8Array(await encode(context.getImageData(0, 0, width, height)))
}

function checkSignal(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
}

/** The codec steps, swappable in tests: decode a still's bitmap, and encode one frame of any source. */
export type HomeStillCodec = Readonly<{
  decode: (
    file: Blob
  ) => Promise<{ width: number; height: number; close(): void } & CanvasImageSource>
  encode: (source: CanvasImageSource, width: number, height: number) => Promise<Uint8Array>
}>

const browserStillCodec: HomeStillCodec = {
  decode: (file) => createImageBitmap(file),
  encode: encodeStill,
}

async function convertImage(
  file: Blob,
  signal?: AbortSignal,
  codec: HomeStillCodec = browserStillCodec
): Promise<Uint8Array> {
  checkSignal(signal)
  const bitmap = await codec.decode(file)
  try {
    checkSignal(signal)
    const size = fitHomeUploadSize(bitmap.width, bitmap.height)
    const bytes = await codec.encode(bitmap, size.width, size.height)
    checkSignal(signal)
    return bytes
  } finally {
    bitmap.close()
  }
}

type ImageDecoderLike = {
  tracks: { ready: Promise<void>; selectedTrack?: { frameCount: number } }
  completed: Promise<void>
  decode(options: { frameIndex: number }): Promise<{
    image: VideoFrame
  }>
  close(): void
}

async function convertGif(
  file: Blob,
  progress: Progress,
  signal?: AbortSignal,
  codec: HomeStillCodec = browserStillCodec
) {
  const Decoder = (globalThis as { ImageDecoder?: new (init: object) => ImageDecoderLike })
    .ImageDecoder
  // Without ImageDecoder (older WebKit) a GIF keeps its first frame as a still.
  if (!Decoder) return convertImage(file, signal, codec)
  const decoder = new Decoder({ data: file.stream(), type: 'image/gif' })
  try {
    await decoder.tracks.ready
    // The track is ready from the first bytes; its frame count is whole once all are read.
    await decoder.completed
    checkSignal(signal)
    const count = Math.min(decoder.tracks.selectedTrack?.frameCount ?? 1, HOME_UPLOAD_MAX_FRAMES)
    const frames: WebpFrame[] = []
    let size: { width: number; height: number } | undefined
    for (let index = 0; index < count; index++) {
      checkSignal(signal)
      const { image } = await decoder.decode({ frameIndex: index })
      try {
        size ??= fitHomeUploadSize(image.displayWidth, image.displayHeight)
        frames.push({
          webp: await codec.encode(image, size.width, size.height),
          // VideoFrame durations are microseconds; browsers treat tiny GIF delays as 100 ms.
          durationMs: Math.max(20, (image.duration ?? 100_000) / 1000),
        })
      } finally {
        image.close()
      }
      progress((index + 1) / count)
    }
    if (!size) throw new HomeConvertError('No frames')
    return muxAnimatedWebp(frames, size.width, size.height)
  } finally {
    decoder.close()
  }
}

function once(target: EventTarget, event: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      target.removeEventListener(event, done)
      target.removeEventListener('error', fail)
      resolve()
    }
    const fail = () => {
      target.removeEventListener(event, done)
      target.removeEventListener('error', fail)
      reject(new HomeConvertError('Could not read the clip'))
    }
    target.addEventListener(event, done)
    target.addEventListener('error', fail)
    signal?.addEventListener('abort', fail, { once: true })
  })
}

async function convertVideo(
  file: Blob,
  progress: Progress,
  signal?: AbortSignal,
  codec: HomeStillCodec = browserStillCodec
) {
  const url = URL.createObjectURL(file)
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'
  try {
    const loaded = once(video, 'loadeddata', signal)
    video.src = url
    await loaded
    const duration = Math.min(video.duration || 0, HOME_UPLOAD_MAX_SECONDS)
    if (!(duration > 0) || !video.videoWidth) throw new HomeConvertError('Empty clip')
    const size = fitHomeUploadSize(video.videoWidth, video.videoHeight)
    const count = Math.max(
      1,
      Math.min(HOME_UPLOAD_MAX_FRAMES, Math.floor(duration * HOME_UPLOAD_FPS))
    )
    const step = 1000 / HOME_UPLOAD_FPS
    const frames: WebpFrame[] = []
    for (let index = 0; index < count; index++) {
      checkSignal(signal)
      const at = index / HOME_UPLOAD_FPS
      const seeked = once(video, 'seeked', signal)
      video.currentTime = at
      await seeked
      // A recorded WebM names no length (`Infinity`) until a seek reaches its end.
      if (index > 0 && at >= video.duration) break
      frames.push({ webp: await codec.encode(video, size.width, size.height), durationMs: step })
      progress((index + 1) / count)
    }
    return muxAnimatedWebp(frames, size.width, size.height)
  } finally {
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}

/** Converts an upload to a WebP blob, reporting progress from 0 to 1. */
export async function convertHomeUpload(
  file: File,
  onProgress: Progress = () => {},
  signal?: AbortSignal,
  codec?: HomeStillCodec
): Promise<Blob> {
  const kind = homeUploadKind(file)
  if (!kind) throw new HomeConvertError('Unsupported file')
  if (file.size > HOME_UPLOAD_MAX_INPUT_BYTES) throw new HomeConvertError('File too large')
  onProgress(0)
  let bytes: Uint8Array
  try {
    bytes =
      kind === 'video'
        ? await convertVideo(file, onProgress, signal, codec)
        : kind === 'gif'
          ? await convertGif(file, onProgress, signal, codec)
          : await convertImage(file, signal, codec)
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw error instanceof HomeConvertError ? error : new HomeConvertError('Conversion failed')
  }
  checkSignal(signal)
  if (bytes.length > HOME_UPLOAD_MAX_BYTES) throw new HomeConvertError('Result too large')
  onProgress(1)
  return new Blob([bytes as BlobPart], { type: 'image/webp' })
}

export type HomeUploadState =
  | { kind: 'idle' }
  | { kind: 'converting'; progress: number }
  | { kind: 'failed'; message: string }

/**
 * Runs one upload at a time. A new upload or Cancel aborts the one before it,
 * and only the latest, unaborted conversion may commit (store the file, switch
 * the background, notify); an older conversion that finishes late is dropped.
 */
export function createHomeUploadRunner(deps: {
  convert: (
    file: File,
    onProgress: (fraction: number) => void,
    signal: AbortSignal
  ) => Promise<Blob>
  /** Stores the result and switches to it; ends without either once `signal` aborts. */
  commit: (blob: Blob, signal: AbortSignal) => Promise<void>
  onState: (state: HomeUploadState) => void
}) {
  let latest = 0
  let controller: AbortController | undefined
  const current = (id: number, signal: AbortSignal) => id === latest && !signal.aborted
  return {
    async start(file: File): Promise<void> {
      controller?.abort()
      const id = ++latest
      const own = new AbortController()
      controller = own
      deps.onState({ kind: 'converting', progress: 0 })
      try {
        const blob = await deps.convert(
          file,
          (progress) => current(id, own.signal) && deps.onState({ kind: 'converting', progress }),
          own.signal
        )
        if (!current(id, own.signal)) return
        await deps.commit(blob, own.signal)
        if (current(id, own.signal)) deps.onState({ kind: 'idle' })
      } catch (error) {
        if (!current(id, own.signal)) return
        if (error instanceof DOMException && error.name === 'AbortError') return
        const message =
          error instanceof DOMException && error.name === 'QuotaExceededError'
            ? 'Not enough storage for this background.'
            : homeUploadKind(file) === 'image'
              ? 'Couldn’t convert. Try another image.'
              : 'Couldn’t convert. Try a shorter clip.'
        deps.onState({ kind: 'failed', message })
      }
    },
    cancel(): void {
      controller?.abort()
      latest++
      deps.onState({ kind: 'idle' })
    },
  }
}
