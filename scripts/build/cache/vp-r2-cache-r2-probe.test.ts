// The #1621 R2 probe runs only on Cloudflare against an approved throwaway bucket. These cases
// drive it against a fake that follows the documented Workers R2 API, and against fakes that
// break one documented behaviour each, so the probe cannot pass a bucket that is wrong.
// No bucket, credential or network is involved.
import { createHash } from 'node:crypto'
import { describe, expect, test } from 'bun:test'

import { runR2AtomicityProbe } from './vp-r2-cache-r2-probe.ts'
import probeWorker from './vp-r2-cache-r2-probe-worker.ts'

type Faults = Partial<{
  racyConditionalPut: boolean
  preconditionThrows: boolean
  checksumsAsBytes: boolean
  missingAsUndefined: boolean
  keepsDeleted: boolean
}>

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** One stored object: its bytes, and the digest the bucket recorded for them. */
type FakeObject = { bytes: Buffer<ArrayBuffer>; sha256?: ArrayBuffer }

function fakeBucket(faults: Faults = {}) {
  const objects = new Map<string, FakeObject>()
  const meta = (key: string, entry: FakeObject) => ({
    key,
    size: entry.bytes.length,
    checksums: entry.sha256
      ? { sha256: faults.checksumsAsBytes ? new Uint8Array(entry.sha256) : entry.sha256 }
      : {},
  })
  const missing = () => (faults.missingAsUndefined ? undefined : null)
  return {
    objects,
    async put(key: string, value: Uint8Array, options: { sha256?: string; onlyIf?: Headers } = {}) {
      const bytes = Buffer.from(value)
      const conditional = options.onlyIf?.get('If-None-Match') === '*'
      if (conditional && faults.racyConditionalPut) {
        // Check, yield, then write: concurrent writers all see the key as absent.
        const absent = !objects.has(key)
        await tick()
        if (!absent) return null
      } else if (conditional && objects.has(key)) {
        if (faults.preconditionThrows) throw new Error('PreconditionFailed')
        return null
      }
      const digest = createHash('sha256').update(bytes).digest()
      if (options.sha256 && options.sha256 !== digest.toString('hex')) throw new Error('BadDigest')
      const entry = {
        bytes,
        sha256: options.sha256
          ? digest.buffer.slice(digest.byteOffset, digest.byteOffset + 32)
          : undefined,
      }
      objects.set(key, entry)
      return meta(key, entry)
    },
    async get(key: string) {
      const entry = objects.get(key)
      if (!entry) return missing()
      return {
        ...meta(key, entry),
        body: { cancel: async () => undefined },
        arrayBuffer: async () =>
          entry.bytes.buffer.slice(
            entry.bytes.byteOffset,
            entry.bytes.byteOffset + entry.bytes.length
          ),
      }
    },
    async head(key: string) {
      const entry = objects.get(key)
      return entry ? meta(key, entry) : missing()
    },
    async delete(key: string) {
      if (!faults.keepsDeleted) objects.delete(key)
    },
    async list({ prefix }: { prefix: string }) {
      return {
        objects: [...objects.keys()]
          .filter((key) => key.startsWith(prefix))
          .map((key) => ({ key })),
      }
    },
  }
}

const failed = (receipt: { checks: { name: string; passed: boolean }[] }) =>
  receipt.checks.filter((check) => !check.passed).map((check) => check.name)

describe('R2 binding probe (#1621)', () => {
  test('a bucket that behaves as documented passes every check and is left empty', async () => {
    const bucket = fakeBucket()
    const receipt = await runR2AtomicityProbe(bucket, { writers: 20, rounds: 3 })
    expect(failed(receipt)).toEqual([])
    expect(receipt.status).toBe('passed')
    expect(receipt.checks.filter((check) => check.name.startsWith('atomicity.'))).toHaveLength(3)
    expect(bucket.objects.size).toBe(0)
  })

  test.each([
    ['racyConditionalPut', 'atomicity.round_0'],
    ['preconditionThrows', 'precondition.put_returns_null'],
    ['checksumsAsBytes', 'checksums.sha256_is_array_buffer'],
    ['missingAsUndefined', 'missing.get_and_head_null'],
    ['keepsDeleted', 'cleanup.prefix_empty'],
  ] as const)('a bucket with %s fails %s', async (fault, check) => {
    const receipt = await runR2AtomicityProbe(fakeBucket({ [fault]: true }), {
      writers: 8,
      rounds: 2,
    })
    expect(receipt.status).toBe('failed')
    expect(failed(receipt)).toContain(check)
  })
})

describe('probe Worker', () => {
  const token = 'a'.repeat(48)
  const call = (init: RequestInit & { path?: string } = {}) =>
    probeWorker.fetch(
      new Request(`http://probe.test${init.path ?? '/probe'}`, { method: 'POST', ...init }),
      {
        PROBE_BUCKET: fakeBucket(),
        PROBE_TOKEN: token,
      }
    )

  test('runs the probe only for the bearer of its token', async () => {
    expect((await call()).status).toBe(401)
    expect((await call({ headers: { authorization: 'Bearer wrong' } })).status).toBe(401)
    const response = await call({ headers: { authorization: `Bearer ${token}` } })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(((await response.json()) as { status: string }).status).toBe('passed')
  })

  test('refuses a short token, other routes and out-of-range sizes', async () => {
    const short = await probeWorker.fetch(
      new Request('http://probe.test/probe', {
        method: 'POST',
        headers: { authorization: 'Bearer short' },
      }),
      { PROBE_BUCKET: fakeBucket(), PROBE_TOKEN: 'short' }
    )
    expect(short.status).toBe(401)
    expect((await call({ path: '/', headers: { authorization: `Bearer ${token}` } })).status).toBe(
      404
    )
    expect(
      (await call({ path: '/probe?writers=500', headers: { authorization: `Bearer ${token}` } }))
        .status
    ).toBe(400)
  })
})
