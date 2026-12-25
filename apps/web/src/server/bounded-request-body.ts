import { Effect } from 'effect'

import { keepAliveUntil } from './background-task'
import { runEffectPromise } from './effect/promise-boundary'

/** A request body that could not be read as bounded JSON. */
export class RequestBodyError extends Error {
  constructor(readonly reason: 'invalid' | 'too_large') {
    super(reason === 'too_large' ? 'Request body too large' : 'Invalid JSON body')
    this.name = 'RequestBodyError'
  }
}

function requestAborted(signal: AbortSignal): Effect.Effect<never, RequestBodyError> {
  return Effect.callback((resume) => {
    const onAbort = () => resume(Effect.fail(new RequestBodyError('invalid')))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    return Effect.sync(() => signal.removeEventListener('abort', onAbort))
  })
}

/** The reader and its abort listener live only as long as this body read. */
function readBytes(
  body: ReadableStream<Uint8Array>,
  limit: number,
  options: Readonly<{ signal?: AbortSignal; awaitCancellation: boolean }>
): Effect.Effect<Uint8Array, RequestBodyError> {
  return Effect.scoped(
    Effect.gen(function* () {
      const reader = yield* Effect.acquireRelease(
        Effect.sync(() => body.getReader()),
        (owned) =>
          Effect.suspend(() => {
            const cancelled = owned.cancel().catch(() => undefined)
            // HTTP refusal must not wait on an uncooperative upload source. The Worker owns
            // that acknowledgement through waitUntil, and the reader lock is released now.
            if (!options.awaitCancellation) {
              keepAliveUntil(cancelled)
              owned.releaseLock()
              return Effect.void
            }
            return Effect.promise(() => cancelled).pipe(
              Effect.ensuring(Effect.sync(() => owned.releaseLock()))
            )
          })
      )
      const read = Effect.gen(function* () {
        const chunks: Uint8Array[] = []
        let total = 0
        for (;;) {
          const chunk = yield* Effect.tryPromise({
            try: () => reader.read(),
            catch: () => new RequestBodyError('invalid'),
          })
          if (options.signal?.aborted) return yield* Effect.fail(new RequestBodyError('invalid'))
          if (chunk.done) break
          total += yield* Effect.try({
            try: () => chunk.value.byteLength,
            catch: () => new RequestBodyError('invalid'),
          })
          if (total > limit) return yield* Effect.fail(new RequestBodyError('too_large'))
          chunks.push(chunk.value)
        }
        const bytes = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          bytes.set(chunk, offset)
          offset += chunk.byteLength
        }
        return bytes
      })
      return yield* options.signal ? Effect.raceFirst(read, requestAborted(options.signal)) : read
    })
  )
}

/** Reads and bounds actual bytes, rejecting malformed or oversized claims before reading. */
export function readBoundedRequestBytesEffect(
  request: Readonly<{ body: ReadableStream<Uint8Array> | null; headers: Headers }>,
  limit: number
): Effect.Effect<Uint8Array | null> {
  return Effect.suspend(() => {
    const claimed = request.headers.get('content-length')
    if (claimed !== null && (!/^\d+$/.test(claimed) || Number(claimed) > limit))
      return Effect.succeed(null)
    if (!request.body) return Effect.succeed(null)
    return readBytes(request.body, limit, { awaitCancellation: true }).pipe(
      Effect.catch(() => Effect.succeed(null))
    )
  })
}

/**
 * Content-Length never admits a body on its own. An overflowing stream is cancelled at its first
 * excessive chunk. Refused claims, read failures and absent bodies resolve to null.
 */
export function readBoundedRequestBytes(
  request: Readonly<{ body: ReadableStream<Uint8Array> | null; headers: Headers }>,
  limit: number
): Promise<Uint8Array | null> {
  return runEffectPromise(readBoundedRequestBytesEffect(request, limit))
}

function holdsNul(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\0')
  if (typeof value !== 'object' || value === null) return false
  return Object.entries(value).some(([key, held]) => holdsNul(key) || holdsNul(held))
}

/**
 * JSON whose strings PostgreSQL can hold. It has no way to store a NUL character, so one that got
 * past here would fail the query and answer as an outage. Throws like `JSON.parse`.
 */
export function parseStorableJson(text: string): unknown {
  const value: unknown = JSON.parse(text)
  // Only the escape can spell it (a raw one is not JSON), so other bodies are not walked.
  if (text.includes('\\u0000') && holdsNul(value)) throw new SyntaxError('NUL in a JSON string')
  return value
}

/** Ordinary JSON commands are bounded to one MiB unless their route names a different limit. */
export const DEFAULT_JSON_BODY_LIMIT = 1024 * 1024

export type BoundedJsonRead =
  | Readonly<{ ok: true; value: unknown }>
  | Readonly<{ ok: false; reason: 'invalid' | 'too_large' }>

/** Native bounded JSON program; both the read and request-disconnect lifetime belong to it. */
export function readBoundedJsonEffect(
  request: Request,
  limit: number
): Effect.Effect<BoundedJsonRead> {
  return Effect.gen(function* () {
    const declared = request.headers.get('content-length')
    if (declared !== null) {
      if (!/^\d+$/.test(declared)) return { ok: false, reason: 'invalid' } as const
      if (Number(declared) > limit) return { ok: false, reason: 'too_large' } as const
    }
    if (!request.body || request.signal.aborted) return { ok: false, reason: 'invalid' } as const
    const bytes = yield* readBytes(request.body, limit, {
      signal: request.signal,
      awaitCancellation: false,
    })
    const value = yield* Effect.try({
      try: () => parseStorableJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
      catch: () => new RequestBodyError('invalid'),
    })
    return { ok: true, value } as const
  }).pipe(Effect.catch((error) => Effect.succeed({ ok: false, reason: error.reason } as const)))
}

/**
 * Reads actual streamed bytes and refuses as soon as the bound is exceeded or the client aborts.
 * A source's delayed cancellation acknowledgement never holds the HTTP refusal open.
 */
export function readBoundedJson(request: Request, limit: number): Promise<BoundedJsonRead> {
  return runEffectPromise(readBoundedJsonEffect(request, limit))
}

/** Returns null for a refused, oversized, aborted or malformed JSON body. */
export function readBoundedJsonBody(request: Request, limit: number): Promise<unknown | null> {
  return runEffectPromise(
    readBoundedJsonEffect(request, limit).pipe(Effect.map((read) => (read.ok ? read.value : null)))
  )
}

/**
 * A request's body as text, for a route that parses it itself; an absent body reads as empty.
 * Fails once `limit` bytes are passed, without buffering the rest of the upload.
 */
export function readBoundedTextEffect(
  request: Request,
  limit: number
): Effect.Effect<string, RequestBodyError> {
  return Effect.suspend(() => {
    if (Number(request.headers.get('content-length') ?? 0) > limit)
      return Effect.fail(new RequestBodyError('too_large'))
    if (!request.body) return Effect.succeed('')
    return readBytes(request.body, limit, {
      signal: request.signal,
      awaitCancellation: false,
    }).pipe(Effect.map((bytes) => new TextDecoder().decode(bytes)))
  })
}

export function readBoundedText(request: Request, limit: number): Promise<string> {
  return runEffectPromise(readBoundedTextEffect(request, limit))
}

export function readJsonRequestEffect(
  request: Request,
  limit: number = DEFAULT_JSON_BODY_LIMIT
): Effect.Effect<unknown, RequestBodyError> {
  return readBoundedJsonEffect(request, limit).pipe(
    Effect.flatMap((read) =>
      read.ok ? Effect.succeed(read.value) : Effect.fail(new RequestBodyError(read.reason))
    )
  )
}

/** Bounded request.json() contract, preserving the caller's RequestBodyError handling. */
export function readJsonRequest(
  request: Request,
  limit: number = DEFAULT_JSON_BODY_LIMIT
): Promise<unknown> {
  return runEffectPromise(readJsonRequestEffect(request, limit))
}
