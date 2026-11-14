/**
 * Reads a request body into bytes, enforcing `limit` on the bytes actually streamed.
 *
 * Content-Length is only a claim. It may be absent or wrong, so it never admits a body
 * on its own. A malformed claim, or one above the limit, is refused before any byte is
 * read. Otherwise the stream is read chunk by chunk, and the first chunk that crosses
 * the limit cancels the stream, so an oversized body is never buffered whole.
 *
 * Resolves to null for a refused claim, an oversized stream, a read error, or no body.
 */
export async function readBoundedRequestBytes(
  request: Readonly<{ body: ReadableStream<Uint8Array> | null; headers: Headers }>,
  limit: number
): Promise<Uint8Array | null> {
  const claimed = request.headers.get('content-length')
  if (claimed !== null && (!/^\d+$/.test(claimed) || Number(claimed) > limit)) return null
  if (!request.body) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > limit) {
        await reader.cancel()
        return null
      }
      chunks.push(next.value)
    }
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/**
 * The byte bound for an ordinary JSON API request body when a route names none.
 * Every such body is a small command (ids, titles, sealed message bodies); a
 * route that needs more passes its own limit.
 */
export const DEFAULT_JSON_BODY_LIMIT = 1024 * 1024

export type BoundedJsonRead =
  | Readonly<{ ok: true; value: unknown }>
  | Readonly<{ ok: false; reason: 'invalid' | 'too_large' }>

/**
 * Reads a JSON body of at most `limit` bytes, bounding streamed bytes, not
 * Content-Length: a declared length over the limit is refused before any byte is
 * read, and an undeclared or understated one as soon as the stream crosses it.
 * An aborted request settles at once and cancels its stream. Bytes are kept as
 * the chunks that arrived, so a small body never allocates the whole limit.
 */
export async function readBoundedJson(request: Request, limit: number): Promise<BoundedJsonRead> {
  const declared = request.headers.get('content-length')
  if (declared !== null) {
    if (!/^\d+$/.test(declared)) return { ok: false, reason: 'invalid' }
    if (Number(declared) > limit) return { ok: false, reason: 'too_large' }
  }
  if (!request.body || request.signal.aborted) return { ok: false, reason: 'invalid' }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  const onAbort = () => {
    void reader.cancel().catch(() => undefined)
  }
  request.signal.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      const chunk = await reader.read()
      if (request.signal.aborted) return { ok: false, reason: 'invalid' }
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > limit) {
        void reader.cancel().catch(() => undefined)
        return { ok: false, reason: 'too_large' }
      }
      chunks.push(chunk.value)
    }
  } catch {
    return { ok: false, reason: 'invalid' }
  } finally {
    request.signal.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return {
      ok: true,
      value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown,
    }
  } catch {
    return { ok: false, reason: 'invalid' }
  }
}

/**
 * `readBoundedJson` for callers that only distinguish a body from no usable
 * body. Resolves to null for a refused claim, an oversized or aborted stream,
 * invalid UTF-8 or JSON, or no body.
 */
export async function readBoundedJsonBody(
  request: Request,
  limit: number
): Promise<unknown | null> {
  const read = await readBoundedJson(request, limit)
  return read.ok ? read.value : null
}

/** A request body that could not be read as bounded JSON. */
export class RequestBodyError extends Error {
  constructor(readonly reason: 'invalid' | 'too_large') {
    super(reason === 'too_large' ? 'Request body too large' : 'Invalid JSON body')
    this.name = 'RequestBodyError'
  }
}

/**
 * The bounded replacement for `request.json()`: the same contract (resolves to
 * the parsed value, rejects when there is no usable JSON body), so a handler's
 * existing `try { ... } catch` keeps answering an invalid request, but the body
 * can never be buffered past `limit` bytes.
 */
export async function readJsonRequest(
  request: Request,
  limit: number = DEFAULT_JSON_BODY_LIMIT
): Promise<unknown> {
  const read = await readBoundedJson(request, limit)
  if (!read.ok) throw new RequestBodyError(read.reason)
  return read.value
}
