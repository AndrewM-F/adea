// A Cloudflare R2 *binding* adapter for the shared task-cache transport (adea-ai/adea#1565).
//
// Source and tests only. Nothing here creates a bucket, reads a credential, opens a connection or is wired into a
// build, a workflow or the transport's enable switch. The bucket is injected by the caller: in production it would be
// the R2 binding of a Worker, in the tests it is a fake that follows the documented binding semantics.
//
// The transport (`build-cache/vp-r2-cache.mjs`) asks its store for `put`, `head`, `get`, `delete` and, when the store can fence
// it, `putIfAbsent` or `copyIfAbsent`. This adapter maps those onto the documented R2 Workers API
// (https://developers.cloudflare.com/r2/api/workers/workers-api-reference/):
//
//   put           bucket.put(key, bytes, { sha256 })                  the object is verified by R2 against the digest
//   putIfAbsent   bucket.put(key, bytes, { sha256, onlyIf: Headers })  `If-None-Match: *`; a failed precondition
//                                                                     returns `null`, which is "already there"
//   get           bucket.get(key)                                     `null` for a missing key; size checked before
//                                                                     the body is read
//   head          bucket.head(key)                                    `null` for a missing key
//   delete        bucket.delete(key)
//
// There is no `copyIfAbsent`: the binding has no server-side copy, so the transport falls back to
// `putIfAbsent(key, readBack)`, which it already does for a store that offers only that.
//
// What is documented, and what is not claimed:
//   - Documented: `put` returns `null` when an `onlyIf` condition fails; `onlyIf` accepts a `Headers` object and all
//     conditional headers but `If-Range` are supported; `sha256` is an integrity check on the received object;
//     `head` and `get` return `null` for a missing key; `checksums.sha256` is an `ArrayBuffer`.
//   - Not verified on a live bucket: that `If-None-Match: *` creates the object atomically under concurrent writers.
//     The documentation promises the conditional-header semantics; this repository has no bucket to measure it on and
//     is not allowed to provision one. The transport does not rely on it alone - it validates what it finds when the
//     object is already there, and an object that is another entry is an integrity failure, not a duplicate.
//   - The binding takes no abort signal. The adapter refuses to start a call once the operation is cancelled, and the
//     transport's own deadline bounds the wait for an answer.
//
// The adapter reports a digest only when R2 reports one. It never echoes back the digest it asked R2 to verify, so a
// bucket that did not record a checksum cannot make a corrupt object look verified.
import { createHash } from 'node:crypto'

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

const REQUIRED = ['put', 'get', 'head', 'delete']

function cancelled(signal) {
  if (signal?.aborted) throw new Error('the operation was cancelled')
}

/** The hex digest R2 recorded for an object, or `undefined` when it recorded none. */
function recordedSha256(object) {
  const raw = object?.checksums?.sha256
  if (raw === undefined || raw === null) return undefined
  return Buffer.from(raw).toString('hex')
}

/** What the transport reads of a stored object: its size and, only when R2 recorded one, its digest. */
function describe(object) {
  const digest = recordedSha256(object)
  return digest === undefined ? { size: object.size } : { size: object.size, sha256: digest }
}

/**
 * A transport store over an R2 bucket binding.
 * @param {{ put: Function, get: Function, head: Function, delete: Function }} bucket
 */
export function createR2BindingStore(bucket) {
  for (const method of REQUIRED)
    if (typeof bucket?.[method] !== 'function')
      throw new TypeError(`an R2 bucket binding needs a ${method} method`)
  return {
    async put(key, bytes, { signal } = {}) {
      cancelled(signal)
      const stored = await bucket.put(key, bytes, { sha256: sha256(bytes) })
      // An unconditional put has no precondition to fail: a `null` answer means nothing was stored.
      if (stored === null || stored === undefined)
        throw new Error('the bucket did not store the object')
      return describe(stored)
    },
    async putIfAbsent(key, bytes, { signal } = {}) {
      cancelled(signal)
      const stored = await bucket.put(key, bytes, {
        sha256: sha256(bytes),
        onlyIf: new Headers({ 'If-None-Match': '*' }),
      })
      if (stored === null || stored === undefined) {
        // The precondition failed: the object was already there, and it was not touched. The size is only a
        // convenience, so a cancelled operation answers without starting another call.
        if (signal?.aborted) return { created: false }
        const existing = await bucket.head(key)
        return existing ? { created: false, size: existing.size } : { created: false }
      }
      return { created: true, ...describe(stored) }
    },
    async get(key, { maxBytes, signal } = {}) {
      cancelled(signal)
      const object = await bucket.get(key)
      if (object === null || object === undefined) return null
      // The metadata can resolve after the operation was cancelled: the body is then never read, only released.
      if (signal?.aborted) {
        await Promise.resolve(object.body?.cancel?.()).catch(() => {})
        cancelled(signal)
      }
      // The size is on the metadata: an object over the bound is refused before its body is read.
      if (typeof maxBytes === 'number' && object.size > maxBytes) {
        await object.body?.cancel?.()
        throw new Error('the store returned too many bytes')
      }
      if (typeof object.arrayBuffer !== 'function')
        throw new Error('the bucket returned an object without a body')
      return Buffer.from(await object.arrayBuffer())
    },
    async head(key, { signal } = {}) {
      cancelled(signal)
      const object = await bucket.head(key)
      if (object === null || object === undefined) return null
      return describe(object)
    },
    async delete(key, { signal } = {}) {
      cancelled(signal)
      await bucket.delete(key)
    },
  }
}
