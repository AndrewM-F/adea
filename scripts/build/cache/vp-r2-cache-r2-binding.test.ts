// The R2 binding adapter for the shared task-cache transport, against a fake bucket that follows the documented
// Workers API semantics (adea-ai/adea#1565). No bucket, credential or network is involved, and the transport stays
// off: the last group proves that a disabled transport never reaches the bucket.
//
// The fake is a model of the documentation, not a measurement of R2. What it does:
//   put      stores the bytes; `sha256` is checked against the received bytes and a mismatch throws; `onlyIf` as a
//            `Headers` object with `If-None-Match: *` returns `null` when the key exists and stores nothing
//   get      `null` for a missing key; otherwise an object with `size`, `arrayBuffer()` and a `body` that can be cancelled
//   head     `null` for a missing key; otherwise metadata with `size` and, only when a checksum was provided, `checksums`
//   delete   removes the key and is idempotent
// Whether R2 makes `If-None-Match: *` atomic under concurrent writers is not measured here.
import { createHash } from 'node:crypto'
import { describe, expect, test } from 'bun:test'

import {
  CATEGORY,
  LIMITS,
  createTransport,
  entryObjectKey,
  handleRemoteCache,
  lookupEntry,
  publishEntry,
  readBlob,
  type CacheStore,
  type TransportFailure,
} from './vp-r2-cache.ts'
import { syntheticEntry, testScope } from './vp-r2-cache-fixtures.ts'
import { createR2BindingStore as buildBindingStore } from './vp-r2-cache-r2-binding.ts'

/**
 * The store the adapter builds. `CacheStore` declares `putIfAbsent` optional, because a store
 * need not offer one; this adapter always does, and the conditional-write cases below prove it.
 */
type BindingStore = CacheStore & Required<Pick<CacheStore, 'putIfAbsent'>>

const createR2BindingStore = (bucket: unknown): BindingStore =>
  buildBindingStore(bucket) as BindingStore

/** The answer a store or the transport gave; a fallback names the category it refused for. */
function succeeded<T extends { ok: true }>(result: T | TransportFailure): T {
  if (!result.ok) throw new Error(`the transport fell back on ${result.category}`)
  return result
}

/** The fallback a refused call answers with. */
function failed(result: { ok: true } | TransportFailure): TransportFailure {
  if (result.ok) throw new Error('the transport answered instead of falling back')
  return result
}

const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

type Call = { op: string; key: string; conditional?: boolean }

function fakeBucket(options: { recordChecksums?: boolean } = {}) {
  const objects = new Map<string, Buffer>()
  const calls: Call[] = []
  const cancelledBodies: string[] = []
  const metadata = (key: string, bytes: Buffer) => ({
    key,
    size: bytes.length,
    checksums:
      options.recordChecksums === false
        ? {}
        : { sha256: createHash('sha256').update(bytes).digest() },
  })
  const bucket = {
    objects,
    calls,
    cancelledBodies,
    async put(
      key: string,
      value: Uint8Array,
      putOptions: { sha256?: string; onlyIf?: Headers } = {}
    ) {
      const bytes = Buffer.from(value)
      calls.push({ op: 'put', key, conditional: putOptions.onlyIf !== undefined })
      if (putOptions.sha256 !== undefined && putOptions.sha256 !== sha256Hex(bytes))
        throw new Error('the received object does not match the provided checksum')
      if (putOptions.onlyIf?.get('if-none-match') === '*' && objects.has(key)) return null
      objects.set(key, bytes)
      return metadata(key, bytes)
    },
    async get(key: string) {
      calls.push({ op: 'get', key })
      const bytes = objects.get(key)
      if (bytes === undefined) return null
      return {
        ...metadata(key, bytes),
        body: { cancel: async () => void cancelledBodies.push(key) },
        arrayBuffer: async () => {
          calls.push({ op: 'read-body', key })
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length)
        },
      }
    },
    async head(key: string) {
      calls.push({ op: 'head', key })
      const bytes = objects.get(key)
      return bytes === undefined ? null : metadata(key, bytes)
    },
    async delete(key: string) {
      calls.push({ op: 'delete', key })
      objects.delete(key)
    },
  }
  return bucket
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const scope = testScope()

describe('the store operations over a bucket binding', () => {
  test('a binding without the four methods is refused', () => {
    expect(() => createR2BindingStore({ put: () => null })).toThrow(/needs a get method/)
    expect(() => createR2BindingStore(null as never)).toThrow(TypeError)
  })

  test('put, head, get and delete round-trip, and the reported digest is the one R2 recorded', async () => {
    const bucket = fakeBucket()
    const store = createR2BindingStore(bucket)
    const bytes = Buffer.from('an output archive')
    const written = await store.put('blobs/a', bytes)
    expect(written).toEqual({ size: bytes.length, sha256: sha256Hex(bytes) })
    expect(await store.head('blobs/a')).toEqual({ size: bytes.length, sha256: sha256Hex(bytes) })
    const read = await store.get('blobs/a', { maxBytes: 1_000 })
    expect(read && Buffer.from(read).equals(bytes)).toBe(true)
    await store.delete('blobs/a')
    await store.delete('blobs/a')
    expect(await store.get('blobs/a')).toBeNull()
    expect(await store.head('blobs/a')).toBeNull()
  })

  test('a bucket that recorded no checksum reports none: the asked-for digest is never echoed back', async () => {
    const store = createR2BindingStore(fakeBucket({ recordChecksums: false }))
    const written = await store.put('blobs/a', Buffer.from('x'))
    expect(written).toEqual({ size: 1 })
    expect(await store.head('blobs/a')).toEqual({ size: 1 })
  })

  test('every write asks R2 to verify the digest of the bytes it was given', async () => {
    const bucket = fakeBucket()
    let seen: string | undefined
    const original = bucket.put.bind(bucket)
    bucket.put = async (key, value, options) => {
      seen = options?.sha256
      return original(key, value, options)
    }
    const bytes = Buffer.from('verified')
    await createR2BindingStore(bucket).put('blobs/v', bytes)
    expect(seen).toBe(sha256Hex(bytes))
  })

  test('an object over the bound is refused before its body is read', async () => {
    const bucket = fakeBucket()
    const store = createR2BindingStore(bucket)
    await store.put('blobs/big', Buffer.alloc(100))
    await expect(store.get('blobs/big', { maxBytes: 99 })).rejects.toThrow(/too many bytes/)
    expect(bucket.calls.some((call) => call.op === 'read-body')).toBe(false)
    expect(bucket.cancelledBodies).toEqual(['blobs/big'])
    expect((await store.get('blobs/big', { maxBytes: 100 }))?.length).toBe(100)
  })

  test('a cancelled operation starts no call on the bucket', async () => {
    const bucket = fakeBucket()
    const store = createR2BindingStore(bucket)
    const controller = new AbortController()
    controller.abort()
    const { signal } = controller
    await expect(store.put('k', Buffer.from('x'), { signal })).rejects.toThrow(/cancelled/)
    await expect(store.putIfAbsent('k', Buffer.from('x'), { signal })).rejects.toThrow(/cancelled/)
    await expect(store.get('k', { signal })).rejects.toThrow(/cancelled/)
    await expect(store.head('k', { signal })).rejects.toThrow(/cancelled/)
    await expect(store.delete('k', { signal })).rejects.toThrow(/cancelled/)
    expect(bucket.calls).toEqual([])
  })

  test('a get whose metadata resolves after the cancel releases the body and never reads it', async () => {
    const bucket = fakeBucket()
    const store = createR2BindingStore(bucket)
    await store.put('blobs/late', Buffer.alloc(64))
    bucket.calls.length = 0
    const release = deferred()
    const original = bucket.get.bind(bucket)
    bucket.get = async (key) => {
      await release.promise
      return original(key)
    }
    const controller = new AbortController()
    const pending = store.get('blobs/late', { maxBytes: 1_000, signal: controller.signal })
    controller.abort()
    release.resolve()
    await expect(pending).rejects.toThrow(/cancelled/)
    expect(bucket.calls.some((call) => call.op === 'read-body')).toBe(false)
    expect(bucket.cancelledBodies).toEqual(['blobs/late'])
  })

  test('a get for a missing key still answers null when it resolves after the cancel', async () => {
    const bucket = fakeBucket()
    const release = deferred()
    const original = bucket.get.bind(bucket)
    bucket.get = async (key) => {
      await release.promise
      return original(key)
    }
    const controller = new AbortController()
    const pending = createR2BindingStore(bucket).get('blobs/none', { signal: controller.signal })
    controller.abort()
    release.resolve()
    expect(await pending).toBeNull()
  })

  test('a conditional put refused after the cancel starts no head call and still reports "already there"', async () => {
    const bucket = fakeBucket()
    const store = createR2BindingStore(bucket)
    await store.putIfAbsent('entries/e', Buffer.from('first'))
    bucket.calls.length = 0
    const release = deferred()
    const original = bucket.put.bind(bucket)
    bucket.put = async (key, value, options) => {
      await release.promise
      return original(key, value, options)
    }
    const controller = new AbortController()
    const pending = store.putIfAbsent('entries/e', Buffer.from('second'), {
      signal: controller.signal,
    })
    controller.abort()
    release.resolve()
    expect(await pending).toEqual({ created: false })
    expect(bucket.calls.map((call) => call.op)).toEqual(['put'])
    expect(bucket.objects.get('entries/e')?.toString()).toBe('first')
  })

  test('a conditional put refused with no cancel still reads the existing size', async () => {
    const bucket = fakeBucket()
    const store = createR2BindingStore(bucket)
    await store.putIfAbsent('entries/e', Buffer.from('first'))
    expect(await store.putIfAbsent('entries/e', Buffer.from('second'))).toEqual({
      created: false,
      size: 5,
    })
  })

  test('putIfAbsent creates once; the second writer is told it was already there and changes nothing', async () => {
    const bucket = fakeBucket()
    const store = createR2BindingStore(bucket)
    const first = Buffer.from('first')
    expect(await store.putIfAbsent('entries/e', first)).toEqual({
      created: true,
      size: first.length,
      sha256: sha256Hex(first),
    })
    const second = Buffer.from('second, longer')
    expect(await store.putIfAbsent('entries/e', second)).toEqual({
      created: false,
      size: first.length,
    })
    expect(bucket.objects.get('entries/e')?.equals(first)).toBe(true)
    // Every create asked for the precondition; none was an unconditional write.
    const puts = bucket.calls.filter((call) => call.op === 'put')
    expect(puts.every((call) => call.conditional)).toBe(true)
  })

  test('the adapter offers no copy: the transport must promote with putIfAbsent', () => {
    const store = createR2BindingStore(fakeBucket())
    expect('copyIfAbsent' in store).toBe(false)
    expect('copy' in store).toBe(false)
    expect(typeof store.putIfAbsent).toBe('function')
  })
})

describe('the transport over the adapter', () => {
  const entry = syntheticEntry('binding')

  test('a published entry is found, and its archive reads back by digest', async () => {
    const bucket = fakeBucket()
    const store = createR2BindingStore(bucket)
    const published = await publishEntry(store, entry, { scope })
    expect(published.ok).toBe(true)
    expect(succeeded(published).created).toBe(true)
    const found = await lookupEntry(store, entry, { scope })
    expect(found.ok).toBe(true)
    const blob = await readBlob(store, succeeded(found).envelope.blob_id, { scope })
    expect(blob.ok).toBe(true)
    expect(Buffer.from(entry.blob).equals(succeeded(blob).bytes)).toBe(true)
  })

  test('the final objects are written only through the precondition; only staging is written plainly', async () => {
    const bucket = fakeBucket()
    await publishEntry(createR2BindingStore(bucket), entry, { scope })
    const puts = bucket.calls.filter((call) => call.op === 'put')
    expect(puts.length).toBeGreaterThan(0)
    for (const call of puts) {
      if (call.key.startsWith('staging/')) expect(call.conditional).toBe(false)
      else expect(call.conditional).toBe(true)
    }
    // The staging objects are gone; only the entry and its archive remain.
    expect([...bucket.objects.keys()].some((key) => key.startsWith('staging/'))).toBe(false)
    expect(bucket.objects.size).toBe(2)
  })

  test('the same entry published again is an idempotent duplicate and writes nothing new', async () => {
    const bucket = fakeBucket()
    const store = createR2BindingStore(bucket)
    await publishEntry(store, entry, { scope })
    const before = new Map(bucket.objects)
    const again = await publishEntry(store, entry, { scope })
    expect(again.ok).toBe(true)
    expect(succeeded(again).duplicate).toBe(true)
    expect(bucket.objects.size).toBe(before.size)
    for (const [key, bytes] of before) expect(bucket.objects.get(key)?.equals(bytes)).toBe(true)
  })

  test('two publications of the same entry at once leave one entry and one archive', async () => {
    const bucket = fakeBucket()
    const store = createR2BindingStore(bucket)
    const results = await Promise.all([
      publishEntry(store, entry, { scope }),
      publishEntry(store, entry, { scope }),
    ])
    expect(results.every((result) => result.ok)).toBe(true)
    expect(bucket.objects.size).toBe(2)
  })

  test('an object that is another entry under the key is an integrity failure, not a duplicate', async () => {
    const bucket = fakeBucket()
    const store = createR2BindingStore(bucket)
    const key = entryObjectKey(scope, Buffer.from(entry.key), Buffer.from(entry.secondaryKey))
    bucket.objects.set(key, Buffer.from('not an envelope'))
    const result = await publishEntry(store, entry, { scope })
    expect(result.ok).toBe(false)
    expect(failed(result).category).toBe(CATEGORY.integrity)
    // The foreign object was not overwritten.
    expect(bucket.objects.get(key)?.toString()).toBe('not an envelope')
  })
})

describe('eviction and loss are misses, never failures or replays of wrong bytes', () => {
  const entry = syntheticEntry('eviction')

  async function published() {
    const bucket = fakeBucket()
    const store = createR2BindingStore(bucket)
    const result = await publishEntry(store, entry, { scope })
    return { bucket, store, result: succeeded(result) }
  }

  test('an evicted entry is a miss', async () => {
    const { bucket, store, result } = await published()
    bucket.objects.delete(result.entryKey)
    const found = await lookupEntry(store, entry, { scope })
    expect(found.ok).toBe(false)
    expect(failed(found).category).toBe(CATEGORY.notFound)
  })

  test('an evicted archive behind a surviving entry is a miss for the archive, so the client rebuilds', async () => {
    const { bucket, store, result } = await published()
    bucket.objects.delete(result.blobKey)
    expect((await lookupEntry(store, entry, { scope })).ok).toBe(true)
    const blob = await readBlob(store, result.envelope.blob_id, { scope })
    expect(blob.ok).toBe(false)
    expect(failed(blob).category).toBe(CATEGORY.notFound)
  })

  test('an archive that changed under its digest is refused, not replayed', async () => {
    const { bucket, store, result } = await published()
    bucket.objects.set(result.blobKey, Buffer.from('tampered archive'))
    const blob = await readBlob(store, result.envelope.blob_id, { scope })
    expect(blob.ok).toBe(false)
    expect(failed(blob).category).toBe(CATEGORY.integrity)
  })

  test('a publication after the entry was evicted writes it again', async () => {
    const { bucket, store, result } = await published()
    bucket.objects.delete(result.entryKey)
    const again = await publishEntry(store, entry, { scope })
    expect(again.ok).toBe(true)
    expect(succeeded(again).created).toBe(true)
    expect((await lookupEntry(store, entry, { scope })).ok).toBe(true)
  })

  test('a bucket that fails every call is a fallback, never an exception', async () => {
    const failing = {
      put: async () => {
        throw new Error('bucket unavailable')
      },
      get: async () => {
        throw new Error('bucket unavailable')
      },
      head: async () => {
        throw new Error('bucket unavailable')
      },
      delete: async () => {
        throw new Error('bucket unavailable')
      },
    }
    const store = createR2BindingStore(failing)
    const found = await lookupEntry(store, entry, { scope })
    expect(found.ok).toBe(false)
    expect(failed(found).category).toBe(CATEGORY.storeRead)
    const result = await publishEntry(store, entry, { scope })
    expect(result.ok).toBe(false)
    expect(failed(result).category).toBe(CATEGORY.storeWrite)
  })
})

describe('the transport stays off', () => {
  test('a disabled transport answers with a refusal and never touches the bucket', async () => {
    const bucket = fakeBucket()
    const transport = createTransport({ scope, store: createR2BindingStore(bucket) })
    for (const request of [
      { method: 'POST', path: '/fetch', body: Buffer.alloc(0), headers: {} },
      { method: 'POST', path: '/store', body: Buffer.alloc(0), headers: {} },
      { method: 'GET', path: '/blob/abc', headers: {} },
    ]) {
      const answer = await handleRemoteCache(request, transport, {
        authorize: async () => ({ allow: true, scope: scope.id }),
      })
      expect(answer.status).toBe(503)
    }
    expect(bucket.calls).toEqual([])
    expect(LIMITS.maxRequestBytes).toBeGreaterThan(0)
  })
})
