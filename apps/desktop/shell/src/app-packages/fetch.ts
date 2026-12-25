// Network reads for app sources. A source's token is sent only to the source's own origin: redirects
// are followed by hand, and a hop to another origin (a registry handing off to object storage, say)
// goes without it. Every read has a byte ceiling and a timeout, and archive bodies are hashed as
// they stream to disk; a download that stops coming in is given up.
import { createHash } from 'node:crypto'
import { closeSync, openSync, writeSync } from 'node:fs'

import { downloadableUrl } from './catalog'

/** A download that brought nothing in for this long is given up. */
const STALLED_MS = 30_000

export type SourceAuth = Readonly<{ header: string; value: string }>

export type SourceFetchOptions = Readonly<{
  fetch?: typeof fetch
  /** Credentials for `authOrigin` only. */
  auth?: SourceAuth | null
  authOrigin?: string
  timeoutMs: number
  maxBytes: number
  /** Ends the read when aborted. */
  signal?: AbortSignal
}>

export class SourceFetchError extends Error {
  constructor(
    readonly code:
      | 'unreachable'
      | 'not_found'
      | 'forbidden'
      | 'too_large'
      | 'http_error'
      | 'redirect_loop'
      | 'stalled'
      | 'cancelled',
    readonly status?: number
  ) {
    super(status === undefined ? code : `${code} (${status})`)
  }
}

async function request(url: string, options: SourceFetchOptions): Promise<Response> {
  const fetcher = options.fetch ?? fetch
  let current = new URL(downloadableUrl(new URL(url)))
  const timeout = AbortSignal.timeout(options.timeoutMs)
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout
  for (let hop = 0; hop < 6; hop++) {
    const headers: Record<string, string> = {}
    if (options.auth && options.authOrigin && current.origin === options.authOrigin)
      headers[options.auth.header] = options.auth.value
    let response: Response
    try {
      response = await fetcher(current, {
        headers,
        redirect: 'manual',
        signal,
      })
    } catch {
      throw new SourceFetchError('unreachable')
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location) throw new SourceFetchError('http_error', response.status)
      try {
        const next = new URL(downloadableUrl(new URL(location, current)))
        if (current.protocol === 'https:' && next.protocol !== 'https:') throw new Error()
        current = next
      } catch {
        throw new SourceFetchError('http_error', response.status)
      }
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 404) throw new SourceFetchError('not_found', 404)
      if (response.status === 401 || response.status === 403)
        throw new SourceFetchError('forbidden', response.status)
      throw new SourceFetchError('http_error', response.status)
    }
    const length = Number(response.headers.get('content-length') ?? Number.NaN)
    if (Number.isFinite(length) && length > options.maxBytes) {
      await response.body?.cancel()
      throw new SourceFetchError('too_large')
    }
    return response
  }
  throw new SourceFetchError('redirect_loop')
}

/** Reads a small file (a catalog icon) whole, within `maxBytes`. */
export async function fetchBytes(url: string, options: SourceFetchOptions): Promise<Buffer> {
  const response = await request(url, options)
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of response.body ?? []) {
    total += chunk.byteLength
    if (total > options.maxBytes) throw new SourceFetchError('too_large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** Reads a small JSON document (a catalog). */
export async function fetchJson(url: string, options: SourceFetchOptions): Promise<unknown> {
  const body = await fetchBytes(url, options)
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    throw new SourceFetchError('http_error')
  }
}

/**
 * Streams an archive to `path` (created exclusively), returning its size and SHA-256. Stops as
 * soon as the body passes `maxBytes`, when nothing came in for `stalledMs`, or on `signal`.
 */
export async function downloadToFile(
  url: string,
  path: string,
  options: SourceFetchOptions &
    Readonly<{ stalledMs?: number; onProgress?: (bytes: number) => void }>
): Promise<Readonly<{ bytes: number; sha256: string }>> {
  const stop = new AbortController()
  const { promise: stopped, reject } = Promise.withResolvers<never>()
  stopped.catch(() => undefined)
  const giveUp = (code: 'stalled' | 'cancelled') => {
    const error = new SourceFetchError(code)
    reject(error)
    stop.abort(error)
  }
  const cancel = () => giveUp('cancelled')
  if (options.signal?.aborted) cancel()
  options.signal?.addEventListener('abort', cancel, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  const alive = () => {
    clearTimeout(timer)
    timer = setTimeout(() => giveUp('stalled'), options.stalledMs ?? STALLED_MS)
  }
  let fd: number | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    alive()
    const response = await Promise.race([
      stopped,
      request(url, { ...options, signal: stop.signal }),
    ])
    const hash = createHash('sha256')
    fd = openSync(path, 'wx', 0o600)
    let total = 0
    reader = response.body?.getReader()
    for (;;) {
      if (!reader) break
      alive()
      const { done, value: chunk } = await Promise.race([stopped, reader.read()])
      if (done) break
      total += chunk.byteLength
      if (total > options.maxBytes) throw new SourceFetchError('too_large')
      hash.update(chunk)
      let written = 0
      while (written < chunk.byteLength)
        written += writeSync(fd, chunk, written, chunk.byteLength - written)
      options.onProgress?.(total)
    }
    return { bytes: total, sha256: hash.digest('hex') }
  } catch (error) {
    void reader?.cancel().catch(() => undefined)
    throw error
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', cancel)
    if (fd !== undefined) closeSync(fd)
  }
}
