import 'fake-indexeddb/auto'
import { describe, expect, test } from 'bun:test'
import { newSyncItemId } from '@adea-ai/runtime-gateway-protocol/device-sync'

import { createDeviceSync } from '../../src/device-sync'
import {
  createIndexedDbSyncIndex,
  createMemorySyncIndex,
  deleteIndexedDbSyncIndex,
  type DeviceSyncOutboxStore,
  type QueuedSyncWrite,
} from '../../src/device-sync-store'
import { adeaWorkspaceId, syncWorld, workspaceId } from './support/device-sync-server'

const blob = (fill: number, size = 256) => new Uint8Array(size).fill(fill)
const write = (entryId: string, fill: number): QueuedSyncWrite =>
  ({
    entryId,
    kind: 'put',
    namespace: 'files',
    itemId: `item_${entryId}`,
    entry: {
      entryVersion: 1,
      entryId,
      kind: 'put',
      namespace: 'files',
      itemId: `item_${entryId}`,
      hlc: { wallMs: 1_700_000_000_000, counter: 0, node: 'dpk_' },
      path: `${entryId}.txt`,
      objectId: `object_${entryId}`,
      dataKey: { ckv: 1, nonce: 'bm9uY2U', ciphertext: 'c2VhbA' },
      plaintextSha256: '0'.repeat(64),
      size: 256,
      parents: [],
      authorKeyId: 'dpk_a',
    },
    object: {
      objectId: `object_${entryId}`,
      blob: blob(fill),
      ciphertextSha256: '1'.repeat(64),
    },
    stage: 'sealed',
    appendAttempted: false,
    queuedAt: '2026-11-01T00:00:00.000Z',
    attempts: 0,
  }) as unknown as QueuedSyncWrite

describe('device-sync outbox: bounded scans and row semantics', () => {
  test('a flush settles an incremental batch against the 10k-scale queue with one opening and one closing scan', async () => {
    const w = await syncWorld()
    const fixture = createMemorySyncIndex()
    const sendable = 40
    const unsent = 9_960
    w.server.setOffline(true)
    const seeder = w.client(w.keys.phone, fixture.outbox)
    for (let index = 0; index < sendable; index += 1)
      await seeder.queuePut('files', newSyncItemId(), blob(index), {
        path: `Synced/folder/file-${index}.bin`,
        contentType: 'application/octet-stream',
      })
    w.server.setOffline(false)
    const real = await fixture.outbox.list()
    const unsentRows = Array.from({ length: unsent }, (_, index) => {
      const base = real[index % real.length]!
      const entryId = `sen_unsent_${String(index).padStart(4, '0')}`
      return {
        ...base,
        entryId,
        itemId: `unsent_${index}`,
        entry: {
          ...base.entry,
          entryId,
          itemId: `unsent_${index}`,
          authorKeyId: `dpk_${'0'.repeat(32)}`,
        },
        object: {
          ...base.object!,
          objectId: `sob_unsent_${String(index).padStart(4, '0')}`,
          blob: blob(index, 512),
        },
      } as QueuedSyncWrite
    })
    const inner = createMemorySyncIndex().outbox
    for (const row of [...real, ...unsentRows]) await inner.save(row)
    const counts = { listCalls: 0, rowsRead: 0, saves: 0, drops: 0, lands: 0 }
    const counted = {
      async list() {
        const rows = await inner.list()
        counts.listCalls += 1
        counts.rowsRead += rows.length
        return rows
      },
      async save(row: QueuedSyncWrite) {
        counts.saves += 1
        return inner.save(row)
      },
      async drop(entryId: string, related?: readonly string[]) {
        counts.drops += 1
        return inner.drop(entryId, related)
      },
      async land(entryId: string, original: QueuedSyncWrite) {
        counts.lands += 1
        return inner.land(entryId, original)
      },
    }
    const client = w.client(w.keys.phone, counted)
    const flushed = await client.flush()
    expect(flushed.delivered.map((row) => row.entryId)).toEqual(real.map((row) => row.entryId))
    expect(flushed.refused).toEqual([])
    expect(flushed.pending).toBe(unsent)
    expect(await inner.list()).toEqual(unsentRows)
    // One list opens the batch, one counts what remains: no per-write full queue scan.
    expect(counts).toEqual({
      listCalls: 2,
      rowsRead: real.length + unsentRows.length + unsentRows.length,
      saves: sendable * 3,
      drops: sendable,
      lands: 0,
    })
    expect(w.server.log.map((entry) => entry.entryId)).toEqual(real.map((row) => row.entryId))
  })

  test('the memory outbox keeps order, clones rows and linked drops/lands like the durable index', async () => {
    const index = createMemorySyncIndex()
    const outbox = index.outbox
    const first = write('a', 1)
    const second = write('b', 2)
    const third = write('c', 3)
    for (const row of [first, second, third]) await outbox.save(row)
    // Replacing a row keeps its place; copies isolate the store from the caller and from list callers.
    const replacement = { ...second, attempts: 2 }
    await outbox.save(replacement)
    replacement.attempts = 99
    ;(replacement.object!.blob as Uint8Array).fill(99)
    const listed = await outbox.list()
    expect(listed.map((row) => [row.entryId, row.attempts])).toEqual([
      ['a', 0],
      ['b', 2],
      ['c', 0],
    ])
    ;(listed[0]!.object!.blob as Uint8Array).fill(77)
    ;(listed[0] as { attempts: number }).attempts = 55
    expect((await outbox.list())[0]!.attempts).toBe(0)
    expect((await outbox.list())[0]!.object!.blob[0]).toBe(1)
    // A replay lands on its original in the original's place and the replay row leaves.
    const replay = write('d', 4)
    await outbox.save(replay)
    await outbox.land('d', { ...first, landedAs: 'd', landedSeq: 7 })
    expect((await outbox.list()).map((row) => [row.entryId, row.landedAs, row.landedSeq])).toEqual([
      ['a', 'd', 7],
      ['b', undefined, undefined],
      ['c', undefined, undefined],
    ])
    // Dropping linked originals clears them together and leaves unrelated rows in order.
    await outbox.drop('a', ['c'])
    expect((await outbox.list()).map((row) => row.entryId)).toEqual(['b'])
    await outbox.land('missing', { ...third, landedAs: 'missing', landedSeq: 8 })
    expect((await outbox.list()).map((row) => row.entryId)).toEqual(['b'])
    await index.clear()
    expect(await outbox.list()).toEqual([])
  })
})

const withBlob = (entryId: string, bytes: Uint8Array): QueuedSyncWrite => {
  const base = write(entryId, 0)
  return { ...base, object: { ...base.object!, blob: bytes } }
}

const clientFor = (
  w: Awaited<ReturnType<typeof syncWorld>>,
  outbox: DeviceSyncOutboxStore,
  fetch: typeof globalThis.fetch = w.server.fetch
) =>
  createDeviceSync({
    fetch,
    workspaceId: adeaWorkspaceId,
    controlPlaneWorkspaceId: workspaceId,
    signingKey: () => w.keys.phone,
    keyring: () => w.keyring(),
    contentKeys: async () => [w.ck1],
    now: w.now,
    outbox,
  })

describe('device-sync outbox: overlapping clients and byte-range copies', () => {
  for (const storage of ['memory', 'IndexedDB'] as const)
    test(`${storage}: a delayed failure on one client does not resurrect a row settled by another`, async () => {
      const w = await syncWorld()
      const workspace = `wsp_review-overlap-${storage}`
      const open = () =>
        storage === 'memory'
          ? createMemorySyncIndex()
          : createIndexedDbSyncIndex({ controlPlaneWorkspaceId: workspace })
      const indexA = open()
      const indexB = storage === 'memory' ? indexA : open()
      const queued = await clientFor(w, indexA.outbox).queuePut(
        'files',
        newSyncItemId(),
        new Uint8Array([1, 2, 3]),
        { path: 'review-overlap.txt' }
      )
      let markWaiting!: () => void
      const waiting = new Promise<void>((resolve) => {
        markWaiting = resolve
      })
      let release!: () => void
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      let seen = 0
      const delayedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        if (seen++ === 0) {
          markWaiting()
          await released
          throw new TypeError('fetch failed')
        }
        return w.server.fetch(input, init)
      }) as unknown as typeof fetch
      const flushingA = clientFor(w, indexA.outbox, delayedFetch).flush()
      await waiting
      const flushedB = await clientFor(w, indexB.outbox).flush()
      expect(flushedB.delivered).toEqual([
        { entryId: queued.entryId, seq: 1, objectId: queued.objectId },
      ])
      expect(await indexB.outbox.list()).toEqual([])
      release()
      const error = await flushingA.then(
        () => undefined,
        (caught: unknown) => caught
      )
      expect(error).toBeInstanceOf(TypeError)
      expect(await indexA.outbox.list()).toEqual([])
      expect(await indexB.outbox.list()).toEqual([])
      expect(w.server.log.map((entry) => entry.entryId)).toEqual([queued.entryId])
      if (storage === 'IndexedDB')
        await deleteIndexedDbSyncIndex({ controlPlaneWorkspaceId: workspace })
    })

  for (const storage of ['memory', 'IndexedDB'] as const)
    test(`${storage}: sliced and shared blobs are copied as their exact byte range`, async () => {
      const workspace = `wsp_review-bytes-${storage}`
      const open = () =>
        storage === 'memory'
          ? createMemorySyncIndex()
          : createIndexedDbSyncIndex({ controlPlaneWorkspaceId: workspace })
      const index = open()
      const backing = new Uint8Array(64).fill(1)
      const sliced = backing.subarray(16, 32)
      sliced.fill(7)
      const shared = new SharedArrayBuffer(64)
      const sharedView = new Uint8Array(shared, 8, 16)
      sharedView.fill(5)
      await index.outbox.save(withBlob('sliced', sliced))
      await index.outbox.save(withBlob('shared', sharedView))
      backing.fill(9)
      sharedView.fill(9)
      const listed = await index.outbox.list()
      for (const [entryId, fill] of [
        ['sliced', 7],
        ['shared', 5],
      ] as const) {
        const copied = listed.find((row) => row.entryId === entryId)!.object!.blob
        expect([...copied]).toEqual(Array.from({ length: 16 }, () => fill))
        expect(copied.byteOffset).toBe(0)
        expect(copied.byteLength).toBe(16)
        expect(copied.buffer.byteLength).toBe(16)
        expect(copied.buffer).toBeInstanceOf(ArrayBuffer)
      }
      if (storage === 'IndexedDB')
        await deleteIndexedDbSyncIndex({ controlPlaneWorkspaceId: workspace })
    })
})
