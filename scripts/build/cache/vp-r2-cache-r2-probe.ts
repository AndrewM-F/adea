// The live R2 probe for adea-ai/adea#1621: what the task-cache transport assumes of a real bucket.
//
// It measures, on the bucket binding it is given, the questions #1621 leaves open:
//   atomicity     N concurrent `putIfAbsent` writes of different bytes to one fresh key create it
//                 exactly once, every loser is told it was not created, and the stored bytes are the
//                 winner's;
//   precondition  a raw `put` with `onlyIf: If-None-Match: *` on an existing key returns `null`
//                 (it does not throw) and leaves the object unchanged;
//   checksums     `checksums.sha256` on a put result and on `head` is an ArrayBuffer of 32 bytes
//                 equal to the SHA-256 of the bytes;
//   missing       `get` and `head` of a missing key return `null`;
//   cancellation  an aborted signal stops `put` before the bucket is called; an oversized `get`
//                 releases its body and the bucket keeps serving; an unread body can be cancelled.
// Every key lives under one random prefix that the probe deletes at the end, and the probe
// checks the prefix is empty afterwards.
//
// The probe never runs here or in CI. The Worker in vp-r2-cache-r2-probe-worker.ts runs it on
// Cloudflare against a throwaway bucket that Andrew approves (see that file). Tests drive it
// against documented and deliberately broken fake buckets only.

import { createHash, randomUUID } from 'node:crypto'

import { createR2BindingStore } from './vp-r2-cache-r2-binding.ts'

const hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/**
 * What a bucket reports about a stored object: the fields of the Workers R2 API the probe reads.
 * `body` and `arrayBuffer` are what a `get` hands back; a `put` and a `head` report the rest.
 */
export interface ProbeObject {
  readonly key: string
  readonly size: number
  readonly checksums?: { readonly sha256?: unknown }
  readonly body?: { cancel?: () => Promise<void> }
  readonly arrayBuffer?: () => Promise<ArrayBuffer>
}

/** What a `put` reports: the object's checksums, when the bucket records them. */
export interface ProbePutResult {
  readonly checksums?: { readonly sha256?: unknown }
}

/** What the binding store's `putIfAbsent` reports: whether this call created the object, and its digest. */
interface PutIfAbsentResult {
  readonly created: boolean
  readonly size: number
  readonly sha256?: string
}

/** The store operations the probe uses, the way `createR2BindingStore` provides them. */
interface R2BindingStore {
  putIfAbsent(key: string, bytes: Uint8Array): Promise<PutIfAbsentResult>
  put(key: string, bytes: Uint8Array, options?: { signal?: AbortSignal }): Promise<unknown>
  get(key: string, options?: { maxBytes?: number }): Promise<Buffer | null>
  head(key: string): Promise<{ size: number; sha256?: string } | null>
}

/**
 * The slice of the Workers R2 binding the probe exercises. A missing object may answer `null` or,
 * in a broken bucket, `undefined`: reporting that difference is one of the probe's checks.
 */
export interface ProbeBucket {
  put(
    key: string,
    value: Uint8Array,
    options?: { sha256?: string; onlyIf?: Headers }
  ): Promise<ProbePutResult | null>
  get(key: string): Promise<ProbeObject | null | undefined>
  head(key: string): Promise<ProbeObject | null | undefined>
  delete(key: string): Promise<void>
  list?(options: { prefix: string }): Promise<{ objects?: readonly { key: string }[] }>
}

/** How much of the race the probe runs: concurrent writers, and rounds of it. */
export interface R2ProbeOptions {
  readonly writers?: number
  readonly rounds?: number
}

/** One measured question about the bucket. */
export interface R2ProbeCheck {
  readonly name: string
  readonly passed: boolean
  readonly detail: string
}

/** What the probe measured, and its verdict. */
export interface R2ProbeReceipt {
  readonly kind: 'r2-task-cache-binding-probe'
  readonly issue: string
  readonly writers: number
  readonly rounds: number
  readonly checks: R2ProbeCheck[]
  readonly passed: number
  readonly failed: number
  readonly status: 'passed' | 'failed'
}

/** A refused precondition answers `null`, a thrown one is named; both are reported in one line. */
function describeOutcome(outcome: unknown): string {
  return outcome === null ? 'null' : (JSON.stringify(outcome ?? 'undefined') ?? '').slice(0, 80)
}

export async function runR2AtomicityProbe(
  bucket: ProbeBucket,
  options: R2ProbeOptions = {}
): Promise<R2ProbeReceipt> {
  const writers = options.writers ?? 20
  const rounds = options.rounds ?? 5
  const prefix = `adea-1621-probe/${randomUUID()}/`
  // The binding store answers Buffers and always offers the conditional write; the transport's
  // CacheStore type leaves both optional, so the probe reads it through the shape it relies on.
  const store = createR2BindingStore(bucket) as unknown as R2BindingStore
  const checks: R2ProbeCheck[] = []
  const record = (name: string, passed: boolean, detail: string): void => {
    checks.push({ name, passed: passed === true, detail })
  }
  const written = new Set<string>()
  const key = (name: string): string => {
    const full = `${prefix}${name}`
    written.add(full)
    return full
  }

  try {
    // Atomicity, repeated so one lucky interleaving cannot pass it.
    for (let round = 0; round < rounds; round += 1) {
      const target = key(`race-${round}`)
      const bodies = Array.from({ length: writers }, (_, index) =>
        Buffer.from(`writer ${index} round ${round} ${randomUUID()}`)
      )
      const results = await Promise.allSettled(
        bodies.map((bytes) => store.putIfAbsent(target, bytes))
      )
      const errors = results.filter((result) => result.status === 'rejected').length
      const created = results.filter(
        (result): result is PromiseFulfilledResult<PutIfAbsentResult> =>
          result.status === 'fulfilled' && result.value.created === true
      )
      const stored = await store.get(target)
      const winner: { sha256?: string } | undefined =
        created.length === 1 ? created[0].value : undefined
      record(
        `atomicity.round_${round}`,
        errors === 0 &&
          created.length === 1 &&
          stored !== null &&
          bodies.some((bytes) => bytes.equals(stored)) &&
          winner?.sha256 === hex(stored),
        `${writers} writers: ${created.length} created, ${errors} errors`
      )
    }

    // A failed precondition returns null and changes nothing.
    {
      const target = key('precondition')
      const first = Buffer.from(`first ${randomUUID()}`)
      await bucket.put(target, first)
      let outcome: unknown
      try {
        outcome = await bucket.put(target, Buffer.from('second'), {
          onlyIf: new Headers({ 'If-None-Match': '*' }),
        })
      } catch (error) {
        outcome = { threw: (error as Error | undefined)?.name ?? 'Error' }
      }
      const after = await store.get(target)
      record(
        'precondition.put_returns_null',
        outcome === null && after !== null && after.equals(first),
        describeOutcome(outcome)
      )
    }

    // Recorded checksums are ArrayBuffers of the real digest.
    {
      const target = key('checksums')
      const bytes = Buffer.from(`checksum ${randomUUID()}`)
      const put = await bucket.put(target, bytes, { sha256: hex(bytes) })
      const head = await bucket.head(target)
      const isDigest = (value: unknown): boolean =>
        value instanceof ArrayBuffer &&
        value.byteLength === 32 &&
        Buffer.from(value).toString('hex') === hex(bytes)
      record(
        'checksums.sha256_is_array_buffer',
        isDigest(put?.checksums?.sha256) && isDigest(head?.checksums?.sha256),
        `put ${Object.prototype.toString.call(put?.checksums?.sha256)}, head ${Object.prototype.toString.call(head?.checksums?.sha256)}`
      )
    }

    // Missing keys read as null.
    {
      const target = key('missing')
      const got = await bucket.get(target)
      const headed = await bucket.head(target)
      record('missing.get_and_head_null', got === null && headed === null, `${got}, ${headed}`)
    }

    // Cancellation and body release.
    {
      const target = key('cancel')
      const aborted = AbortSignal.abort()
      let threw = false
      try {
        await store.put(target, Buffer.from('never'), { signal: aborted })
      } catch {
        threw = true
      }
      record(
        'cancel.put_stops_before_bucket',
        threw && (await bucket.head(target)) === null,
        threw ? 'refused' : 'stored'
      )

      const big = key('oversized')
      await bucket.put(big, Buffer.alloc(256 * 1024, 7))
      let oversizedRefused = false
      try {
        await store.get(big, { maxBytes: 1024 })
      } catch {
        oversizedRefused = true
      }
      const afterOversized = await store.get(big)
      record(
        'cancel.oversized_get_releases_body',
        oversizedRefused && afterOversized?.length === 256 * 1024,
        `refused ${oversizedRefused}; bucket serves afterwards ${afterOversized?.length === 256 * 1024}`
      )

      // A reader that stops early cancels the body without reading it.
      let releasedCleanly = true
      try {
        const object = await bucket.get(big)
        await object?.body?.cancel?.()
      } catch {
        releasedCleanly = false
      }
      const afterCancel = await store.head(big)
      record(
        'cancel.unread_body_releases',
        releasedCleanly && afterCancel?.size === 256 * 1024,
        `released ${releasedCleanly}`
      )
    }
  } finally {
    await Promise.allSettled([...written].map((name) => bucket.delete(name)))
  }

  if (typeof bucket.list === 'function') {
    const left = await bucket.list({ prefix })
    record(
      'cleanup.prefix_empty',
      (left?.objects ?? []).length === 0,
      `${left?.objects?.length} left`
    )
  } else {
    const left = await Promise.all([...written].map((name) => bucket.head(name)))
    record(
      'cleanup.prefix_empty',
      left.every((object) => object === null),
      'by head'
    )
  }

  const failed = checks.filter((check) => !check.passed).length
  return {
    kind: 'r2-task-cache-binding-probe',
    issue: 'adea-ai/adea#1621',
    writers,
    rounds,
    checks,
    passed: checks.length - failed,
    failed,
    status: failed === 0 ? 'passed' : 'failed',
  }
}
