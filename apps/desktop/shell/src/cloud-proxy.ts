// Same-origin cloud proxy for the shell's loopback server. The bundled client
// calls `/api/*` on its own origin; the shell forwards those requests to the
// canonical desktop cloud origin, so the webview never issues a cross-origin
// API call and every forwarded request still presents the trusted shell origin
// the cloud's desktop lane requires. The origin literal stays owned by
// `apps/desktop/scripts/cloud-config.ts` (scripts/checks/check-desktop-origins.ts).
import { readFileSync } from 'node:fs'
import { mkdtemp, open as openFile, rm, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DESKTOP_TARGET_FILE,
  parseDesktopTarget,
  resolveShellCloudOrigin,
} from '../../scripts/cloud-config.ts'

/**
 * The origin forwarded requests target. It is the origin the client was built
 * for, read from the target record `apps/desktop/scripts/client.ts` persists
 * next to the client, so one build-time decision drives the client and the
 * shell alike, however the shell is launched. The shell
 * never infers a target from how it was launched:
 *
 * - no record, or a malformed one, stops the shell (fail closed);
 * - `ADEA_CLOUD_ORIGIN` may only restate the recorded origin;
 * - a build for a hosted origin outside a release build also needs
 *   `ADEA_ALLOW_HOSTED_CLOUD=true` at run time.
 */
export function resolveCloudOrigin(
  clientRoot: string,
  env: Record<string, string | undefined> = process.env
): string {
  let text: string
  try {
    text = readFileSync(join(clientRoot, DESKTOP_TARGET_FILE), 'utf8')
  } catch {
    throw new Error(
      `The desktop client has no build target (${DESKTOP_TARGET_FILE}); build it with the desktop client build`
    )
  }
  return resolveShellCloudOrigin(parseDesktopTarget(text), {
    explicit: env.ADEA_CLOUD_ORIGIN || undefined,
    allowHosted: env.ADEA_ALLOW_HOSTED_CLOUD,
  })
}

/** Whether the client was built as a release: the same target record, already validated by
 *  `resolveCloudOrigin` at boot. */
export function isReleaseDesktopBuild(clientRoot: string): boolean {
  return (
    parseDesktopTarget(readFileSync(join(clientRoot, DESKTOP_TARGET_FILE), 'utf8')).mode ===
    'release'
  )
}

/** Headers that never travel between the shell process and the cloud. */
const DROPPED_REQUEST_HEADERS = [
  'accept-encoding',
  'connection',
  'content-length',
  'cookie',
  'expect',
  'host',
  'referer',
  'te',
  'upgrade',
] as const
const DROPPED_RESPONSE_HEADERS = [
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'set-cookie',
  'transfer-encoding',
] as const

/** Bun closes a request that is silent for 10 seconds by default. A live event stream is silent
 *  between events and a hosted call can take longer than that, so both would be cut mid-response
 *  (the client saw ERR_INCOMPLETE_CHUNKED_ENCODING and reconnected in a loop). The stream stays
 *  open until the client goes away; every other forwarded call gets a generous bound. */
export function proxyIdleTimeoutSeconds(request: Request): number {
  const streaming = (request.headers.get('accept') ?? '')
    .split(',')
    .some((value) => value.trim().split(';')[0]?.toLowerCase() === 'text/event-stream')
  return streaming ? 0 : 120
}

/**
 * The shell's own push-event stream. It carries every shell event the page listens for (git status,
 * the sign-in callback, the native Settings item) and the terminal and file stream frames, so it is
 * silent between events by design. Bun's default 10 second idle timeout cut it, and because the
 * page's events token is single use, the reconnect was refused (401) and the page never heard from
 * the shell again, which left a terminal on "connecting".
 */
const SHELL_EVENT_STREAM_PATH = '/__adea/events'

/** Idle timeout in seconds for a shell route: none for the event stream, Bun's default otherwise. */
export function shellRouteIdleTimeoutSeconds(pathname: string): number | undefined {
  return pathname === SHELL_EVENT_STREAM_PATH ? 0 : undefined
}

export function cloudProxyRequest(
  url: URL,
  incomingHeaders: Headers,
  cloudOrigin: string,
  shellOrigin: string
): { target: string; headers: Headers } {
  const headers = new Headers(incomingHeaders)
  for (const name of DROPPED_REQUEST_HEADERS) headers.delete(name)
  // The cloud's desktop lane only answers requests that present a trusted
  // shell origin; same-origin GETs carry no Origin header, so the proxy
  // states the one it serves.
  headers.set('origin', shellOrigin)
  return { target: `${cloudOrigin}${url.pathname}${url.search}`, headers }
}

const MAX_CLOUD_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

function isAccessLogin(url: URL): boolean {
  return (
    url.hostname.endsWith('.cloudflareaccess.com') &&
    url.pathname.startsWith('/cdn-cgi/access/login/')
  )
}

/** Bodies below this stay in memory for redirect replay; larger uploads spool to a private temp
 *  file so the shell's memory use stays bounded instead of matching the upload size. */
const INLINE_REPLAY_LIMIT_BYTES = 1024 * 1024
const BODY_CHUNK_BYTES = 64 * 1024

interface ReplayableBody {
  /** A fresh body stream for one upstream attempt. */
  open(): ReadableStream<Uint8Array>
  /** Captures every remaining incoming byte so a later attempt can replay the body. */
  capture(signal?: AbortSignal): Promise<void>
  /** Stops reading the incoming body and removes any temporary spool. */
  dispose(): Promise<void>
}

type CloudBody = ReplayableBody | ArrayBuffer

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  }
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let written = 0
  while (written < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, written, chunk.byteLength - written)
    if (bytesWritten <= 0) throw new Error('could not spool cloud request body')
    written += bytesWritten
  }
}

function createReplayableBody(source: ReadableStream<Uint8Array>): ReplayableBody {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let sourceDone = false
  let disposed = false
  let firstAttemptOpened = false
  let totalBytes = 0
  let memoryChunks: Uint8Array[] = []
  let spoolDir: string | null = null
  let spoolPath: string | null = null
  let spoolWrite: FileHandle | null = null
  const replayHandles = new Set<FileHandle>()
  let readQueue: Promise<unknown> = Promise.resolve()

  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const previous = readQueue
    let release!: () => void
    readQueue = new Promise<void>((resolve) => {
      release = resolve
    })
    return previous.then(work).finally(release)
  }

  async function finishSpoolWrite(): Promise<void> {
    if (!spoolWrite) return
    const handle = spoolWrite
    spoolWrite = null
    await handle.close()
  }

  async function spillToDisk(chunk: Uint8Array): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'adea-cloud-proxy-'))
    const path = join(dir, 'body')
    let handle: FileHandle | null = null
    try {
      handle = await openFile(path, 'w', 0o600)
      for (const buffered of memoryChunks) await writeAll(handle, buffered)
      memoryChunks = []
      await writeAll(handle, chunk)
    } catch (error) {
      await handle?.close().catch(() => undefined)
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    spoolDir = dir
    spoolPath = path
    spoolWrite = handle
  }

  async function captureChunk(chunk: Uint8Array): Promise<void> {
    totalBytes += chunk.byteLength
    if (!spoolPath && totalBytes > INLINE_REPLAY_LIMIT_BYTES) {
      await spillToDisk(chunk)
      return
    }
    if (spoolWrite) {
      await writeAll(spoolWrite, chunk)
      return
    }
    // Copy only the bounded inline prefix so a small view never pins a large chunk buffer.
    memoryChunks.push(chunk.slice())
  }

  function readSourceChunk(): Promise<Uint8Array | null> {
    return serialize(async () => {
      if (sourceDone) return null
      if (!reader) reader = source.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          sourceDone = true
          await finishSpoolWrite()
          return null
        }
        if (!value || value.byteLength === 0) continue
        await captureChunk(value)
        return value
      }
    })
  }

  const cancelSource = () => {
    const cancel = reader ? reader.cancel() : source.cancel()
    void cancel.catch(() => undefined)
  }

  async function capture(signal?: AbortSignal): Promise<void> {
    if (disposed) throw new Error('cloud request body was disposed')
    if (!signal) {
      while (!sourceDone) {
        const chunk = await readSourceChunk()
        if (chunk === null) break
      }
      await finishSpoolWrite()
      return
    }
    throwIfAborted(signal)
    signal.addEventListener('abort', cancelSource, { once: true })
    try {
      while (!sourceDone) {
        throwIfAborted(signal)
        const chunk = await readSourceChunk()
        if (chunk === null) break
      }
      await finishSpoolWrite()
      throwIfAborted(signal)
    } finally {
      signal.removeEventListener('abort', cancelSource)
    }
  }

  function incomingStream(): ReadableStream<Uint8Array> {
    let canceled = false
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (canceled) return
          const chunk = await readSourceChunk()
          if (canceled) return
          if (chunk === null) controller.close()
          else controller.enqueue(chunk)
        } catch (error) {
          if (!canceled) controller.error(error)
        }
      },
      cancel() {
        // Keep the source readable so a same-origin redirect can finish capturing for replay.
        canceled = true
      },
    })
  }

  function memoryReplayStream(): ReadableStream<Uint8Array> {
    let index = 0
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index >= memoryChunks.length) {
          controller.close()
          return
        }
        controller.enqueue(memoryChunks[index]!)
        index += 1
      },
    })
  }

  function fileReplayStream(): ReadableStream<Uint8Array> {
    let handle: FileHandle | null = null
    let opening: Promise<FileHandle> | null = null
    let offset = 0
    let closed = false
    const close = async () => {
      const pendingOpening = opening
      opening = null
      const current = handle
      handle = null
      if (pendingOpening) {
        const opened = await pendingOpening.catch(() => null)
        if (opened) {
          replayHandles.delete(opened)
          await opened.close().catch(() => undefined)
        }
      }
      if (current) {
        replayHandles.delete(current)
        await current.close().catch(() => undefined)
      }
    }
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (closed) return
          if (!handle) {
            if (!spoolPath) throw new Error('cloud request body spool is missing')
            opening = openFile(spoolPath, 'r')
            const opened = await opening
            opening = null
            if (closed) {
              await opened.close().catch(() => undefined)
              return
            }
            handle = opened
            replayHandles.add(opened)
          }
          const buffer = new Uint8Array(BODY_CHUNK_BYTES)
          const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, offset)
          if (closed) return
          if (bytesRead <= 0) {
            await close()
            controller.close()
            return
          }
          offset += bytesRead
          controller.enqueue(bytesRead === buffer.byteLength ? buffer : buffer.slice(0, bytesRead))
        } catch (error) {
          await close()
          if (!closed) controller.error(error)
        }
      },
      async cancel() {
        closed = true
        await close()
      },
    })
  }

  function open(): ReadableStream<Uint8Array> {
    if (disposed) throw new Error('cloud request body was disposed')
    if (!firstAttemptOpened) {
      firstAttemptOpened = true
      return incomingStream()
    }
    if (!sourceDone) throw new Error('cloud request body is still streaming')
    return spoolPath ? fileReplayStream() : memoryReplayStream()
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    try {
      if (reader) await reader.cancel()
      else await source.cancel()
    } catch {
      // The client or upstream may already have closed the body.
    }
    await readQueue.catch(() => undefined)
    if (spoolWrite) {
      const handle = spoolWrite
      spoolWrite = null
      await handle.close().catch(() => undefined)
    }
    for (const handle of replayHandles) {
      replayHandles.delete(handle)
      await handle.close().catch(() => undefined)
    }
    memoryChunks = []
    if (spoolDir) {
      const dir = spoolDir
      spoolDir = null
      spoolPath = null
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  return { open, capture, dispose }
}

function isReplayableBody(body: CloudBody | undefined): body is ReplayableBody {
  return body !== undefined && !(body instanceof ArrayBuffer)
}

/**
 * Fetches from the cloud origin and follows its redirects only while they stay on that origin: a
 * forwarded request carries session headers and a body meant for the cloud alone. Returns the URL
 * instead of a response when a redirect leaves the origin.
 */
async function fetchFromCloud(
  target: string,
  init: { method: string; headers: Headers; body?: CloudBody; signal: AbortSignal }
): Promise<Response | URL> {
  const { origin } = new URL(target)
  let { method, body } = init
  const headers = new Headers(init.headers)
  let url = target
  for (let followed = 0; followed <= MAX_CLOUD_REDIRECTS; followed += 1) {
    throwIfAborted(init.signal)
    const attemptBody = isReplayableBody(body) ? body.open() : body
    // Bun streams a ReadableStream body without a duplex option; Node/undici require
    // `duplex: 'half'` for a streaming upload, so state that contract explicitly.
    const requestInit: RequestInit & { duplex?: 'half' } = {
      method,
      headers,
      body: attemptBody,
      redirect: 'manual',
      signal: init.signal,
    }
    if (attemptBody !== undefined) requestInit.duplex = 'half'
    const response = await fetch(url, requestInit)
    const location = response.headers.get('location')
    if (!REDIRECT_STATUSES.has(response.status) || !location) return response
    await response.body?.cancel().catch(() => undefined)
    const next = new URL(location, url)
    if (next.origin !== origin) return next
    if (
      (response.status === 303 && method !== 'HEAD') ||
      ((response.status === 301 || response.status === 302) && method === 'POST')
    ) {
      method = 'GET'
      body = undefined
      headers.delete('content-type')
    } else if (isReplayableBody(body)) {
      await body.capture(init.signal)
    }
    url = next.href
  }
  throw new Error('too many cloud redirects')
}

function webPageResponse(accessLogin: boolean): Response {
  return Response.json(
    accessLogin
      ? {
          code: 'cloud_access_required',
          message:
            'A web access sign-in page is blocking the workspace API. Contact your deployment administrator, then retry.',
        }
      : {
          code: 'cloud_response_invalid',
          message:
            'The workspace API returned a web page instead of data. Contact your deployment administrator, then retry.',
        },
    { status: 502 }
  )
}

/**
 * Whether the body is read first and sent whole, with its length. The cloud keeps a copy of such a
 * request, to serve it elsewhere when the first server turns it away, and `fetch` can send it again
 * after a dropped idle connection. Neither works for a stream, so only the rest are streamed.
 */
function isSmallBody(request: Request): boolean {
  const length = request.headers.get('content-length')
  return length !== null && /^\d+$/u.test(length) && Number(length) <= INLINE_REPLAY_LIMIT_BYTES
}

export async function proxyCloudRequest(
  request: Request,
  cloudOrigin: string,
  shellOrigin: string
): Promise<Response> {
  const { target, headers } = cloudProxyRequest(
    new URL(request.url),
    request.headers,
    cloudOrigin,
    shellOrigin
  )
  // Propagate client aborts so a closed event stream does not leak the
  // upstream connection.
  const upstreamAbort = new AbortController()
  const onAbort = () => upstreamAbort.abort()
  request.signal.addEventListener('abort', onAbort, { once: true })
  if (request.signal.aborted) upstreamAbort.abort()
  // Keep abort propagation alive through a returned stream even after the explicit
  // listener is removed when the upstream fetch settles.
  const signal = AbortSignal.any([request.signal, upstreamAbort.signal])
  let body: CloudBody | undefined
  try {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      if (!request.body) body = new ArrayBuffer(0)
      else if (isSmallBody(request)) body = await request.arrayBuffer()
      else body = createReplayableBody(request.body)
    }
    const upstream = await fetchFromCloud(target, {
      method: request.method,
      headers,
      body,
      signal,
    })
    // An edge sign-in page answers as a redirect to another origin. Do not
    // expose its URL/query, challenge body, or authentication cookies.
    if (upstream instanceof URL) return webPageResponse(isAccessLogin(upstream))
    // API clients request JSON; never pass an HTML page to JSON bootstrap.
    const expectsJson = (request.headers.get('accept') ?? '')
      .split(',')
      .some((value) => value.trim().split(';')[0]?.toLowerCase() === 'application/json')
    const mediaType = upstream.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (expectsJson && (mediaType === 'text/html' || mediaType === 'application/xhtml+xml')) {
      await upstream.body?.cancel().catch(() => undefined)
      return webPageResponse(false)
    }
    const responseHeaders = new Headers(upstream.headers)
    for (const name of DROPPED_RESPONSE_HEADERS) responseHeaders.delete(name)
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders })
  } catch {
    return Response.json(
      { code: 'cloud_unreachable', message: 'ADEA cloud is unreachable' },
      { status: 502 }
    )
  } finally {
    request.signal.removeEventListener('abort', onAbort)
    if (isReplayableBody(body)) await body.dispose()
  }
}
