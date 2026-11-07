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
// The probe never runs here or in CI. The Worker in vp-r2-cache-r2-probe-worker.mjs runs it on
// Cloudflare against a throwaway bucket that Andrew approves (see that file). Tests drive it
// against documented and deliberately broken fake buckets only.

import { createHash, randomUUID } from 'node:crypto'

import { createR2BindingStore } from './vp-r2-cache-r2-binding.mjs'

const hex = (bytes) => createHash('sha256').update(bytes).digest('hex')

/**
 * @param {{ put: Function, get: Function, head: Function, delete: Function, list?: Function }} bucket
 * @param {{ writers?: number, rounds?: number }} [options]
 */
export async function runR2AtomicityProbe(bucket, options = {}) {
  const writers = options.writers ?? 20
  const rounds = options.rounds ?? 5
  const prefix = `adea-1621-probe/${randomUUID()}/`
  const store = createR2BindingStore(bucket)
  const checks = []
  const record = (name, passed, detail) => checks.push({ name, passed: passed === true, detail })
  const written = new Set()
  const key = (name) => {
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
        (result) => result.status === 'fulfilled' && result.value.created === true
      )
      const stored = await store.get(target)
      const winner = created.length === 1 ? created[0].value : undefined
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
      let outcome
      try {
        outcome = await bucket.put(target, Buffer.from('second'), {
          onlyIf: new Headers({ 'If-None-Match': '*' }),
        })
      } catch (error) {
        outcome = { threw: error?.name ?? 'Error' }
      }
      const after = await store.get(target)
      record(
        'precondition.put_returns_null',
        outcome === null && after !== null && after.equals(first),
        outcome === null ? 'null' : JSON.stringify(outcome ?? 'undefined').slice(0, 80)
      )
    }

    // Recorded checksums are ArrayBuffers of the real digest.
    {
      const target = key('checksums')
      const bytes = Buffer.from(`checksum ${randomUUID()}`)
      const put = await bucket.put(target, bytes, { sha256: hex(bytes) })
      const head = await bucket.head(target)
      const isDigest = (value) =>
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
