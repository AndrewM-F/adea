// One pinned file, streamed to a `.part` within its pinned size. A retry resumes what an earlier
// attempt left with an HTTP range. The caller checks the digest before anything reads the bytes.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, rm, stat } from 'node:fs/promises'

/** The part of `fetch` a download uses; injectable for tests. */
export type DownloadFetch = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string> }
) => Promise<
  Readonly<{ ok: boolean; status: number; url: string; body: ReadableStream<Uint8Array> | null }>
>

const REPORT_BYTES = 512 * 1024

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** The host answered, but not with the pinned file. Any other failure is the connection's. */
export class DownloadRefusedError extends Error {
  override name = 'DownloadRefusedError'
}

/** Refuses a redirect off the pinned host and anything past the pinned size. */
export async function downloadPinnedFile(
  url: string,
  part: string,
  options: Readonly<{
    /** What the errors call it, such as "the browser download". */
    label: string
    bytes: number
    host: string
    fetch: DownloadFetch
    timeoutMs: number
    /** Gives up when no bytes arrive for this long; without it only `timeoutMs` bounds the wait. */
    stallMs?: number
    signal?: AbortSignal
    onReceived?: (receivedBytes: number) => void
  }>
): Promise<void> {
  const { label, bytes } = options
  let have = 0
  try {
    have = (await stat(part)).size
  } catch {
    have = 0
  }
  if (have > bytes) {
    await rm(part, { force: true })
    have = 0
  }
  if (have === bytes) return

  const stalled = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const alive = () => {
    if (options.stallMs === undefined) return
    clearTimeout(timer)
    timer = setTimeout(() => stalled.abort(new Error(`${label} stalled`)), options.stallMs)
  }
  const signal = AbortSignal.any([
    AbortSignal.timeout(options.timeoutMs),
    stalled.signal,
    ...(options.signal ? [options.signal] : []),
  ])
  alive()
  try {
    signal.throwIfAborted()
    const response = await options.fetch(url, {
      signal,
      headers: have > 0 ? { range: `bytes=${have}-` } : {},
    })
    if (!response.body || !(response.ok || response.status === 206)) {
      await response.body?.cancel().catch(() => undefined)
      throw new DownloadRefusedError(`${label} failed (HTTP ${response.status})`)
    }
    if (new URL(response.url || url).hostname !== options.host) {
      await response.body.cancel().catch(() => undefined)
      throw new DownloadRefusedError(`${label} was redirected away from ${options.host}`)
    }
    // A server that ignores the range sends the whole file again.
    if (response.status !== 206) have = 0
    const file = await open(part, have > 0 ? 'a' : 'w', 0o600)
    let received = have
    let reported = 0
    try {
      for await (const chunk of response.body) {
        alive()
        received += chunk.byteLength
        if (received > bytes) throw new DownloadRefusedError(`${label} is larger than pinned`)
        // A nearly full disk can take only part of a write without an error.
        for (let written = 0; written < chunk.byteLength;)
          written += (await file.write(chunk, written, chunk.byteLength - written)).bytesWritten
        if (received - reported >= REPORT_BYTES || received === bytes) {
          reported = received
          options.onReceived?.(received)
        }
      }
    } finally {
      await file.close()
    }
    signal.throwIfAborted()
    if (received !== bytes) throw new Error(`${label} ended early`)
  } finally {
    clearTimeout(timer)
  }
}
