import 'fake-indexeddb/auto'

import { describe, expect, test } from 'bun:test'
import { generateRelaySigningKeyPair } from '@adea-ai/runtime-gateway-protocol/device-relay'
import { newSyncItemId } from '@adea-ai/runtime-gateway-protocol/device-sync'

import { syncOutboxCounts } from '../../src/device-sync'

import {
  createIndexedDbSyncIndex,
  createMemorySyncIndex,
  deleteIndexedDbSyncIndex,
  DeviceSyncIndexError,
} from '../../src/device-sync-store'
import { createIndexedSyncedSource, createSyncedLibrary } from '../../src/synced-library'
import { codeOf, syncWorld } from './support/device-sync-server'

const canaryPath = 'Synced/outbox-canary-91fe.txt'
const canary = (text = 'outbox-canary-body-91fe') => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

describe('device-sync outbox: retries land once', () => {
  test('an append whose answer was lost converges on one entry, not a self-conflict', async () => {
    const w = await syncWorld()
    const phone = w.client(w.keys.phone)
    const itemId = newSyncItemId()
    w.server.fault({ action: 'append', mode: 'lose' })
    expect(await codeOf(phone.putObject('files', itemId, canary(), { path: canaryPath }))).toBe(
      'SYNC_OFFLINE'
    )
    // The server applied it; the device does not know.
    expect(w.server.log).toHaveLength(1)
    expect((await phone.pending()).map((write) => write.attempts)).toEqual([1])

    const flushed = await phone.flush()
    expect(flushed.delivered.map((write) => write.seq)).toEqual([1])
    expect(flushed.pending).toBe(0)
    expect(w.server.log).toHaveLength(1)
    const state = phone.fold((await phone.pull(0)).entries).get(itemId)
    expect(state?.conflicts).toEqual([])
    expect(decode(await phone.getObject(state!.current!))).toBe('outbox-canary-body-91fe')
  })

  test('every step can be lost or dropped and the write still lands once, in order', async () => {
    const w = await syncWorld()
    const phone = w.client(w.keys.phone)
    const first = newSyncItemId()
    const second = newSyncItemId()
    w.server.setOffline(true)
    const a = await phone.queuePut('files', first, canary('a'), { path: 'a.txt' })
    const b = await phone.queuePut('files', second, canary('b'), { path: 'b.txt' })
    const gone = await phone.queueDelete('files', first, { parents: [a.entryId] })
    expect(await codeOf(phone.flush())).toBe('SYNC_OFFLINE')
    w.server.setOffline(false)
    for (const action of ['uploads', 'r2:PUT', 'commits', 'append'])
      for (const mode of ['drop', 'lose'] as const) w.server.fault({ action, mode })
    let flushes = 0
    for (; (await phone.pending()).length > 0 && flushes < 20; flushes++)
      await phone.flush().catch(() => undefined)
    expect(await phone.pending()).toEqual([])
    expect(w.server.log.map((entry) => entry.entryId)).toEqual([a.entryId, b.entryId, gone.entryId])
    const folded = phone.fold((await phone.pull(0)).entries)
    expect(folded.get(first)?.current).toBeUndefined()
    expect(decode(await phone.getObject(folded.get(second)!.current!))).toBe('b')
  })

  test('a quota refusal stops the queue and keeps it; nothing later jumps ahead', async () => {
    const w = await syncWorld()
    const phone = w.client(w.keys.phone)
    const a = await phone.queuePut('files', newSyncItemId(), canary('a'), { path: 'a.txt' })
    await phone.queuePut('files', newSyncItemId(), canary('b'), { path: 'b.txt' })
    w.server.fault({ action: 'uploads', mode: 'status', status: 409, code: 'SYNC_QUOTA_EXCEEDED' })
    expect(await codeOf(phone.flush())).toBe('SYNC_QUOTA_EXCEEDED')
    expect(w.server.log).toHaveLength(0)
    const pending = await phone.pending()
    expect(pending.map((write) => [write.entryId === a.entryId, write.lastCode ?? null])).toEqual([
      [true, 'SYNC_QUOTA_EXCEEDED'],
      [false, null],
    ])
    expect((await phone.flush()).delivered).toHaveLength(2)
  })

  test('an object the server released before it was appended is sealed again under a new id', async () => {
    const w = await syncWorld()
    const phone = w.client(w.keys.phone)
    const itemId = newSyncItemId()
    const queued = await phone.queuePut('files', itemId, canary(), { path: canaryPath })
    // Uploaded and stored, then the device went away for longer than the abandon window.
    w.server.fault({ action: 'commits', mode: 'drop' })
    expect(await codeOf(phone.flush())).toBe('SYNC_OFFLINE')
    w.server.sweep(queued.objectId)
    const flushed = await phone.flush()
    expect(flushed.delivered).toHaveLength(1)
    expect(flushed.delivered[0]?.entryId).toBe(queued.entryId)
    expect(flushed.delivered[0]?.objectId).not.toBe(queued.objectId)
    const state = phone.fold((await phone.pull(0)).entries).get(itemId)
    expect(state?.current?.objectId).toBe(flushed.delivered[0]!.objectId!)
    expect(decode(await phone.getObject(state!.current!))).toBe('outbox-canary-body-91fe')
    expect(w.server.everything()).not.toContain('canary')
  })
})

describe('device-sync outbox: keys and revocation', () => {
  test('a write queued before a rotation is sealed under the new key before it is sent', async () => {
    const w = await syncWorld()
    const phone = w.client(w.keys.phone)
    const itemId = newSyncItemId()
    w.server.setOffline(true)
    const queued = await phone.queuePut('files', itemId, canary(), { path: canaryPath })
    w.server.setOffline(false)
    // The primary rotated (say, after revoking the laptop) while the phone was offline.
    w.hold(w.keys.phone, [w.ck2, w.ck1])
    w.hold(w.keys.primary, [w.ck2, w.ck1])
    w.hold(w.keys.laptop, [w.ck1])
    await phone.flush()
    expect(w.server.log[0]?.entryId).toBe(queued.entryId)
    expect(w.server.log[0]?.ckv).toBe(2)
    // A device left on the old key opens nothing of it.
    const stale = await w.client(w.keys.laptop).pull(0)
    expect(stale.waitingForKey).toBe(true)
    expect(stale.entries).toEqual([])
    const state = w.client(w.keys.primary).fold((await w.client(w.keys.primary).pull(0)).entries)
    const version = state.get(itemId)!.current!
    expect(version.dataKey.ckv).toBe(2)
    expect(decode(await w.client(w.keys.primary).getObject(version))).toBe(
      'outbox-canary-body-91fe'
    )
  })

  test('a write already offered to append is resent as is, never resealed into a duplicate', async () => {
    const w = await syncWorld()
    const phone = w.client(w.keys.phone)
    const itemId = newSyncItemId()
    w.server.fault({ action: 'append', mode: 'lose' })
    await phone.putObject('files', itemId, canary(), { path: canaryPath }).catch(() => undefined)
    w.hold(w.keys.phone, [w.ck2, w.ck1])
    expect((await phone.flush()).delivered).toHaveLength(1)
    expect(w.server.log).toHaveLength(1)
    expect(w.server.log[0]?.ckv).toBe(1)
  })

  test('a revoked key: its queued writes are refused, kept for the person, and never retried', async () => {
    const w = await syncWorld()
    const laptop = w.client(w.keys.laptop)
    const first = await laptop.queuePut('files', newSyncItemId(), canary('a'), { path: 'a.txt' })
    await w.revoke(w.keys.laptop)
    const flushed = await laptop.flush()
    expect(flushed.delivered).toEqual([])
    expect(flushed.refused).toEqual([{ entryId: first.entryId, code: 'SYNC_AUTHOR_REVOKED' }])
    expect(w.server.log).toHaveLength(0)
    const before = w.server.requests.length
    expect((await laptop.flush()).refused).toEqual([])
    expect(w.server.requests.length).toBe(before)
    expect((await laptop.pending())[0]?.refused).toBe('SYNC_AUTHOR_REVOKED')
    await laptop.discard(first.entryId)
    expect(await laptop.pending()).toEqual([])
  })

  test('putObject still answers with the entry, seq and object it landed as', async () => {
    const w = await syncWorld()
    const phone = w.client(w.keys.phone)
    const put = await phone.putObject('files', newSyncItemId(), canary(), { path: canaryPath })
    expect(put.seq).toBe(1)
    expect(w.server.log[0]?.entryId).toBe(put.entryId)
    expect(w.server.log[0]?.objectIds).toEqual([put.objectId])
    expect(await phone.pending()).toEqual([])
  })
})

describe('device-sync index: restart recovery', () => {
  test('a queued write survives a restart in IndexedDB and lands once after it', async () => {
    const w = await syncWorld()
    const index = createIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_restart-1' })
    const itemId = newSyncItemId()
    w.server.fault({ action: 'append', mode: 'lose' })
    await w
      .client(w.keys.phone, index.outbox)
      .putObject('files', itemId, canary(), { path: canaryPath })
      .catch(() => undefined)
    // The tab closes. A new one opens the same index.
    const reopened = createIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_restart-1' })
    const phone = w.client(w.keys.phone, reopened.outbox)
    expect((await phone.pending()).map((write) => write.itemId)).toEqual([itemId])
    expect((await phone.flush()).delivered).toHaveLength(1)
    expect(w.server.log).toHaveLength(1)
    await deleteIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_restart-1' })
  })

  test('the index holds ciphertext only: no path, name, content or key', async () => {
    const w = await syncWorld()
    const index = createIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_canary-1' })
    const phone = w.client(w.keys.phone, index.outbox)
    await phone.putObject('files', newSyncItemId(), canary(), { path: canaryPath })
    w.server.setOffline(true)
    await phone.queuePut('files', newSyncItemId(), canary(), { path: canaryPath })
    w.server.setOffline(false)
    const source = createIndexedSyncedSource({ sync: phone, log: index.log })
    await createSyncedLibrary(source).refresh()
    const kept = JSON.stringify({
      log: await index.log.read(),
      outbox: (await index.outbox.list()).map((write) => ({
        ...write,
        object: write.object && {
          ...write.object,
          blob: Buffer.from(write.object.blob).toString('latin1'),
        },
      })),
    })
    expect(kept).toContain('sen_')
    expect(kept).not.toContain('canary')
    expect(kept).not.toContain('Synced/')
    await deleteIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_canary-1' })
  })

  test('a reload lists kept items while offline, says so, and reads only what is new once back', async () => {
    const w = await syncWorld()
    const index = createMemorySyncIndex()
    const desktop = w.client(w.keys.primary)
    await desktop.putObject('files', newSyncItemId(), canary('one'), { path: 'one.txt' })
    const phone = w.client(w.keys.phone, index.outbox)
    const first = await createSyncedLibrary(
      createIndexedSyncedSource({ sync: phone, log: index.log })
    ).refresh()
    expect(first.connection).toBe('live')
    expect(first.items.map((item) => item.name)).toEqual(['one.txt'])

    w.server.setOffline(true)
    const reloaded = createSyncedLibrary(
      createIndexedSyncedSource({ sync: w.client(w.keys.phone, index.outbox), log: index.log })
    )
    expect(await codeOf(reloaded.refresh())).toBe('SYNC_OFFLINE')
    const offline = reloaded.kept()!
    expect(offline.connection).toBe('offline')
    expect(offline.syncedAt).toBe(first.syncedAt!)
    expect(offline.items.map((item) => item.name)).toEqual(['one.txt'])

    w.server.setOffline(false)
    await desktop.putObject('files', newSyncItemId(), canary('two'), { path: 'two.txt' })
    const before = w.server.requests.filter((request) => request.url.endsWith('/log')).length
    const back = await reloaded.refresh()
    expect(back.connection).toBe('live')
    expect(back.items.map((item) => item.name).toSorted()).toEqual(['one.txt', 'two.txt'])
    const logReads = w.server.requests.filter((request) => request.url.endsWith('/log'))
    expect(logReads.length - before).toBe(1)
    expect(logReads.at(-1)?.body).toContain('"afterSeq":1')
  })

  test('a log served shorter than one read before a restart is refused, not shown as offline', async () => {
    const w = await syncWorld()
    const index = createMemorySyncIndex()
    const desktop = w.client(w.keys.primary)
    await desktop.putObject('files', newSyncItemId(), canary('one'), { path: 'one.txt' })
    await desktop.putObject('files', newSyncItemId(), canary('two'), { path: 'two.txt' })
    const phone = w.client(w.keys.phone)
    await createSyncedLibrary(createIndexedSyncedSource({ sync: phone, log: index.log })).refresh()
    // The server (or someone in front of it) rolls the log back to one entry.
    w.server.log.splice(1)
    const reloaded = createSyncedLibrary(
      createIndexedSyncedSource({ sync: w.client(w.keys.phone), log: index.log })
    )
    expect(await codeOf(reloaded.refresh())).toBe('SYNC_LOG_ROLLED_BACK')
    // Even a reader that starts from zero is checked against the kept head.
    expect(
      await codeOf(
        createIndexedSyncedSource({ sync: w.client(w.keys.phone), log: index.log }).pull(0)
      )
    ).toBe('SYNC_LOG_ROLLED_BACK')
    expect(await codeOf(index.log.append({ cursor: 1, entries: [] }))).toBe(
      'SYNC_INDEX_ROLLED_BACK'
    )
    expect(new DeviceSyncIndexError('SYNC_INDEX_ROLLED_BACK').code).toBe('SYNC_INDEX_ROLLED_BACK')
  })

  test('a revoked session sees its kept items marked unauthorized; kept entries by a revoked author drop like on a fresh read', async () => {
    const w = await syncWorld()
    const index = createMemorySyncIndex()
    await w
      .client(w.keys.laptop)
      .putObject('files', newSyncItemId(), canary('x'), { path: 'x.txt' })
    const phoneLibrary = () =>
      createSyncedLibrary(
        createIndexedSyncedSource({ sync: w.client(w.keys.phone), log: index.log })
      )
    expect((await phoneLibrary().refresh()).items).toHaveLength(1)
    await w.revoke(w.keys.phone)
    const library = phoneLibrary()
    expect(await codeOf(library.refresh())).toBe('SYNC_AUTHOR_REVOKED')
    const refused = library.kept()!
    expect(refused.connection).toBe('unauthorized')
    expect(refused.connectionCode).toBe('SYNC_AUTHOR_REVOKED')
    expect(refused.items).toHaveLength(1)
  })

  test('the library reports queued and refused writes as counts only', async () => {
    const w = await syncWorld()
    const phone = w.client(w.keys.phone)
    w.server.setOffline(true)
    await phone.queuePut('files', newSyncItemId(), canary(), { path: canaryPath })
    const library = createSyncedLibrary(
      createIndexedSyncedSource({ sync: phone, log: createMemorySyncIndex().log })
    )
    expect(await codeOf(library.refresh())).toBe('SYNC_OFFLINE')
    const snapshot = library.kept()!
    expect(snapshot.connection).toBe('offline')
    expect(snapshot.outbox).toEqual({ pending: 1, refused: 0 })
    expect(snapshot.items).toEqual([])
  })

  // Every refresh checks the pull against the kept cursor. It used to read (and, in memory, deep
  // copy) the whole kept log for that one number: about 7 ms a refresh at 5,000 entries.
  test('a refresh reads the kept cursor, not the kept entries', async () => {
    for (const index of [
      createMemorySyncIndex(),
      createIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_cursor-1' }),
    ]) {
      const w = await syncWorld()
      await w.client(w.keys.primary).putObject('files', newSyncItemId(), canary('one'), {
        path: 'one.txt',
      })
      let reads = 0
      const log = {
        ...index.log,
        read: () => {
          reads += 1
          return index.log.read()
        },
      }
      const library = createSyncedLibrary(
        createIndexedSyncedSource({ sync: w.client(w.keys.phone), log })
      )
      await library.refresh()
      const afterRestore = reads
      expect((await library.refresh()).items.map((item) => item.name)).toEqual(['one.txt'])
      expect(reads).toBe(afterRestore)
      expect(await index.log.cursor()).toBe(1)
    }
    await deleteIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_cursor-1' })
  })

  test('a pull that repeats a seq keeps one copy of it', async () => {
    const index = createMemorySyncIndex()
    const entry = (seq: number, entryId: string) =>
      ({ seq, entryId }) as unknown as Parameters<typeof index.log.append>[0]['entries'][number]
    await index.log.append({ cursor: 2, entries: [entry(2, 'b'), entry(1, 'a'), entry(2, 'b')] })
    expect((await index.log.read()).entries.map((kept) => kept.seq)).toEqual([1, 2])
  })

  test('clear forgets the log and the queue', async () => {
    const index = createIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_clear-1' })
    await index.log.append({ cursor: 3, entries: [] })
    await index.clear()
    expect(await index.log.read()).toEqual({ cursor: 0, entries: [] })
    expect(await index.outbox.list()).toEqual([])
  })
})

// Content-key recovery design 4.5 (adea#1935): R6 the queue holds until this device's keys are
// current; R7 a refused write stays until the person saw it or its change landed again; R8 after
// re-approval refused writes go out again as new writes under the new key; G12 kept keys open only.
describe('device-sync outbox: key state, refusals and re-approval', () => {
  test('a failed read of the wraps holds the queue: nothing is resealed or sent', async () => {
    const w = await syncWorld()
    const phone = w.client(w.keys.phone)
    const queued = await phone.queuePut('files', newSyncItemId(), canary(), { path: canaryPath })
    w.hold(w.keys.phone, new Error('SYNC_CONTENT_KEYS_UNAVAILABLE'))
    const before = w.server.requests.length
    expect(await codeOf(phone.flush())).toBe('SYNC_HOLD_FOR_KEYS')
    expect(w.server.requests.length).toBe(before)
    expect(await phone.pending()).toMatchObject([{ entryId: queued.entryId, attempts: 0 }])
    w.hold(w.keys.phone, [w.ck1])
    expect((await phone.flush()).delivered).toHaveLength(1)
  })

  test('a device the log shows a newer key than it holds holds its queue until that key arrives', async () => {
    const w = await syncWorld()
    w.hold(w.keys.primary, [w.ck2, w.ck1])
    await w.client(w.keys.primary).putObject('files', newSyncItemId(), canary('new'), {
      path: 'new.txt',
    })
    const laptop = w.client(w.keys.laptop)
    expect((await laptop.pull(0)).waitingForKey).toBe(true)
    await laptop.queuePut('files', newSyncItemId(), canary(), { path: canaryPath })
    // Today's laptop would seal this under ckv 1, which a device shut out at the rotation holds.
    expect(await codeOf(laptop.flush())).toBe('SYNC_HOLD_FOR_KEYS')
    expect(w.server.log).toHaveLength(1)
    w.hold(w.keys.laptop, [w.ck2, w.ck1])
    expect((await laptop.flush()).delivered).toHaveLength(1)
    expect(w.server.log.map((entry) => entry.ckv)).toEqual([2, 2])
  })

  test('a refused write stays listed until its item lands again; other items do not clear it', async () => {
    const w = await syncWorld()
    const phone = w.client(w.keys.phone)
    const itemId = newSyncItemId()
    w.server.fault({ action: 'append', mode: 'status', code: 'SYNC_ENTRY_TOO_LARGE', status: 413 })
    const big = await phone.queuePut('files', itemId, canary('big'), { path: 'big.txt' })
    expect((await phone.flush()).refused).toEqual([
      { entryId: big.entryId, code: 'SYNC_ENTRY_TOO_LARGE' },
    ])
    await phone.putObject('files', newSyncItemId(), canary('other'), { path: 'other.txt' })
    expect((await phone.pending()).map((write) => write.entryId)).toEqual([big.entryId])
    await phone.putObject('files', itemId, canary('smaller'), { path: 'big.txt' })
    expect(await phone.pending()).toEqual([])
  })

  test('the same item refused again for the same reason is listed once, as its newer change', async () => {
    const w = await syncWorld()
    const phone = w.client(w.keys.phone)
    const itemId = newSyncItemId()
    for (const text of ['big-1', 'big-2']) {
      w.server.fault({
        action: 'append',
        mode: 'status',
        code: 'SYNC_ENTRY_TOO_LARGE',
        status: 413,
      })
      await phone.queuePut('files', itemId, canary(text), { path: 'big.txt' })
      await phone.flush()
    }
    const left = await phone.pending()
    expect(left).toHaveLength(1)
    expect(left[0]?.refused).toBe('SYNC_ENTRY_TOO_LARGE')
  })

  test('a write queued under a key the device no longer signs with is replayed, never sent as is', async () => {
    const w = await syncWorld()
    const outbox = createMemorySyncIndex().outbox
    w.server.setOffline(true)
    const old = await w.client(w.keys.laptop, outbox).queuePut('files', newSyncItemId(), canary(), {
      path: canaryPath,
    })
    w.server.setOffline(false)
    const fresh = await generateRelaySigningKeyPair('device')
    await w.approve(fresh)
    const again = w.client(fresh, outbox)
    expect((await again.flush()).delivered).toEqual([])
    expect(w.server.log).toHaveLength(0)
    const [replayed] = await again.replayRevoked()
    expect(replayed?.entryId).toBe(old.entryId)
    expect((await again.flush()).delivered.map((write) => write.entryId)).toEqual([
      replayed!.replayedAs,
    ])
    expect(w.server.log.map((entry) => entry.authorKeyId)).toEqual([fresh.keyId])
    expect(await again.pending()).toMatchObject([
      { entryId: old.entryId, landedAs: replayed!.replayedAs, landedSeq: 1 },
    ])
    await again.discard(old.entryId)
    expect(await again.pending()).toEqual([])
  })

  test('a revoked key marks every queued write refused at once and sends nothing more', async () => {
    const w = await syncWorld()
    const laptop = w.client(w.keys.laptop)
    const first = await laptop.queuePut('files', newSyncItemId(), canary('a'), { path: 'a.txt' })
    const second = await laptop.queuePut('files', newSyncItemId(), canary('b'), { path: 'b.txt' })
    await w.revoke(w.keys.laptop)
    const before = w.server.requests.length
    const flushed = await laptop.flush()
    expect(flushed.refused).toEqual([
      { entryId: first.entryId, code: 'SYNC_AUTHOR_REVOKED' },
      { entryId: second.entryId, code: 'SYNC_AUTHOR_REVOKED' },
    ])
    // Only the first write's first call went out; the second was never tried under that key.
    expect(w.server.requests.length).toBe(before + 1)
  })

  test('after re-approval refused writes land as new writes under the new key, opened with kept keys', async () => {
    const w = await syncWorld()
    const outbox = createMemorySyncIndex().outbox
    const itemId = newSyncItemId()
    const laptop = w.client(w.keys.laptop, outbox)
    const old = await laptop.queuePut('files', itemId, canary(), { path: canaryPath })
    await w.revoke(w.keys.laptop)
    await laptop.flush()
    // Revoked, the laptop's old key opens nothing new: replay waits for a key the keyring allows.
    expect(await laptop.replayRevoked()).toEqual([])

    // Paired again under a new key after the rotation that shut the old one out. The relay wraps
    // only ckv 2 to the new key; ckv 1, which sealed the queued write, is kept on the device.
    const fresh = await generateRelaySigningKeyPair('device')
    await w.approve(fresh)
    w.hold(fresh, [w.ck2])
    const again = w.client(fresh, outbox, [w.ck1])
    const replayed = await again.replayRevoked()
    expect(replayed).toHaveLength(1)
    expect(replayed[0]!.entryId).toBe(old.entryId)
    const replay = replayed[0]!.replayedAs
    expect(replay).not.toBe(old.entryId)
    expect(await again.replayRevoked()).toEqual([])
    // Queued is not landed: the original is kept, not yet discardable, and counted once.
    expect((await again.pending()).find((write) => write.entryId === old.entryId)).toMatchObject({
      refused: 'SYNC_AUTHOR_REVOKED',
      replayedAs: replay,
    })
    expect(
      (await again.pending()).find((write) => write.entryId === old.entryId)?.landedAs
    ).toBeUndefined()
    expect((await again.flush()).delivered.map((write) => write.entryId)).toEqual([replay])
    // Adea's answer for that exact entry lands it: the replay row leaves and the original records
    // where, together.
    expect(await again.pending()).toMatchObject([
      { entryId: old.entryId, replayedAs: replay, landedAs: replay, landedSeq: 1 },
    ])
    expect(w.server.log).toHaveLength(1)
    const [landed] = w.server.log
    expect(landed!.authorKeyId).toBe(fresh.keyId)
    expect(landed!.ckv).toBe(2)
    expect(w.server.log.some((entry) => entry.authorKeyId === w.keys.laptop.keyId)).toBe(false)
    w.hold(w.keys.primary, [w.ck2, w.ck1])
    const primary = w.client(w.keys.primary)
    const version = primary.fold((await primary.pull(0)).entries).get(itemId)!.current!
    expect(version.dataKey.ckv).toBe(2)
    expect(decode(await primary.getObject(version))).toBe('outbox-canary-body-91fe')
  })

  test('kept keys open but never seal: with only kept keys, a new write cannot be made', async () => {
    const w = await syncWorld()
    w.hold(w.keys.phone, new Error('SYNC_CONTENT_KEYS_UNAVAILABLE'))
    const phone = w.client(w.keys.phone, undefined, [w.ck1])
    expect(
      await codeOf(phone.queuePut('files', newSyncItemId(), canary(), { path: canaryPath }))
    ).toBe('SYNC_CONTENT_KEYS_UNAVAILABLE')
    expect(await phone.pending()).toEqual([])
  })

  test('a replay whose answer was lost lands once on the next flush; a restart queues no second replay', async () => {
    const w = await syncWorld()
    const outbox = createMemorySyncIndex().outbox
    const old = await w
      .client(w.keys.laptop, outbox)
      .queuePut('files', newSyncItemId(), canary(), { path: canaryPath })
    await w.revoke(w.keys.laptop)
    await w.client(w.keys.laptop, outbox).flush()
    const fresh = await generateRelaySigningKeyPair('device')
    await w.approve(fresh)
    const [replayed] = await w.client(fresh, outbox).replayRevoked()
    w.server.fault({ action: 'append', mode: 'lose' })
    expect(await codeOf(w.client(fresh, outbox).flush())).not.toBe('accepted')
    // The append landed but its answer did not: nothing is marked landed yet.
    expect(w.server.log).toHaveLength(1)
    const original = () => w.client(fresh, outbox).pending()
    expect((await original()).find((write) => write.entryId === old.entryId)?.landedAs).toBe(
      undefined
    )
    // A restart (a new client on the same queue) neither replays again nor lands without an answer.
    const restarted = w.client(fresh, outbox)
    expect(await restarted.replayRevoked()).toEqual([])
    expect((await restarted.flush()).delivered.map((write) => write.entryId)).toEqual([
      replayed!.replayedAs,
    ])
    expect(w.server.log).toHaveLength(1)
    expect(await restarted.pending()).toMatchObject([
      { entryId: old.entryId, landedAs: replayed!.replayedAs, landedSeq: 1 },
    ])
  })

  test('a refused replay leaves the original kept and not landed', async () => {
    const w = await syncWorld()
    const outbox = createMemorySyncIndex().outbox
    const old = await w
      .client(w.keys.laptop, outbox)
      .queuePut('files', newSyncItemId(), canary(), { path: canaryPath })
    await w.revoke(w.keys.laptop)
    await w.client(w.keys.laptop, outbox).flush()
    const fresh = await generateRelaySigningKeyPair('device')
    await w.approve(fresh)
    const again = w.client(fresh, outbox)
    const [replayed] = await again.replayRevoked()
    w.server.fault({ action: 'append', mode: 'status', code: 'SYNC_ENTRY_TOO_LARGE', status: 413 })
    expect((await again.flush()).refused).toEqual([
      { entryId: replayed!.replayedAs, code: 'SYNC_ENTRY_TOO_LARGE' },
    ])
    const rows = await again.pending()
    expect(rows.find((write) => write.entryId === old.entryId)).toMatchObject({
      refused: 'SYNC_AUTHOR_REVOKED',
    })
    expect(rows.find((write) => write.entryId === old.entryId)?.landedAs).toBeUndefined()
    expect(await again.replayRevoked()).toEqual([])
  })

  test('a replay that cannot open the old key stays counted until its replacement is queued', async () => {
    const w = await syncWorld()
    const outbox = createMemorySyncIndex().outbox
    const old = await w
      .client(w.keys.laptop, outbox)
      .queuePut('files', newSyncItemId(), canary(), { path: canaryPath })
    await w.revoke(w.keys.laptop)
    await w.client(w.keys.laptop, outbox).flush()
    const fresh = await generateRelaySigningKeyPair('device')
    await w.approve(fresh)
    w.hold(fresh, [w.ck2])
    const again = w.client(fresh, outbox)
    expect(await codeOf(again.replayRevoked())).toBe('SYNC_KEY_UNAVAILABLE')
    expect((await again.pending()).map((write) => write.entryId)).toEqual([old.entryId])
    expect((await createSyncedLibrary(again).refresh()).outbox).toEqual({
      pending: 0,
      refused: 1,
    })
    // The marker also survives a stop between marking and saving the replay. Once the missing
    // key arrives, a restarted client queues exactly one replay and counts that change once.
    w.hold(fresh, [w.ck2, w.ck1])
    const restarted = w.client(fresh, outbox)
    expect(await restarted.replayRevoked()).toHaveLength(1)
    expect(await restarted.replayRevoked()).toEqual([])
    expect(syncOutboxCounts(await restarted.pending())).toEqual({ pending: 1, refused: 0 })
    await restarted.flush()
    expect(syncOutboxCounts(await restarted.pending())).toEqual({ pending: 0, refused: 0 })
    expect(w.server.log).toHaveLength(1)
  })

  for (const storage of ['memory', 'IndexedDB'] as const)
    test(`${storage}: dismissing a refused replay also dismisses its original across restart`, async () => {
      const w = await syncWorld()
      const workspace = `wsp_discard-replay-${storage}`
      const open = () =>
        storage === 'memory'
          ? createMemorySyncIndex()
          : createIndexedDbSyncIndex({ controlPlaneWorkspaceId: workspace })
      const index = open()
      const old = await w
        .client(w.keys.laptop, index.outbox)
        .queuePut('files', newSyncItemId(), canary(), { path: canaryPath })
      await w.revoke(w.keys.laptop)
      await w.client(w.keys.laptop, index.outbox).flush()
      const fresh = await generateRelaySigningKeyPair('device')
      await w.approve(fresh)
      const again = w.client(fresh, index.outbox)
      const [replayed] = await again.replayRevoked()
      w.server.fault({
        action: 'append',
        mode: 'status',
        code: 'SYNC_ENTRY_TOO_LARGE',
        status: 413,
      })
      await again.flush()
      const unrelated = await again.queuePut('files', newSyncItemId(), canary('other'), {
        path: 'other.txt',
      })
      await again.discard(replayed!.replayedAs)
      const restarted = w.client(fresh, storage === 'memory' ? index.outbox : open().outbox)
      expect(await restarted.replayRevoked()).toEqual([])
      expect((await restarted.pending()).map((write) => write.entryId)).toEqual([unrelated.entryId])
      expect((await index.outbox.list()).some((write) => write.entryId === old.entryId)).toBe(false)
      await restarted.flush()
      expect(w.server.log.map((entry) => entry.entryId)).toEqual([unrelated.entryId])
      if (storage === 'IndexedDB')
        await deleteIndexedDbSyncIndex({ controlPlaneWorkspaceId: workspace })
    })

  test('dismissing a refused replay removes every earlier replay in its chain', async () => {
    const w = await syncWorld()
    const outbox = createMemorySyncIndex().outbox
    await w.client(w.keys.laptop, outbox).queuePut('files', newSyncItemId(), canary(), {
      path: canaryPath,
    })
    await w.revoke(w.keys.laptop)
    await w.client(w.keys.laptop, outbox).flush()
    const first = await generateRelaySigningKeyPair('device')
    await w.approve(first)
    await w.client(first, outbox).replayRevoked()
    await w.revoke(first)
    await w.client(first, outbox).flush()
    const second = await generateRelaySigningKeyPair('device')
    await w.approve(second)
    const again = w.client(second, outbox)
    const [replayed] = await again.replayRevoked()
    w.server.fault({ action: 'append', mode: 'status', code: 'SYNC_ENTRY_TOO_LARGE', status: 413 })
    await again.flush()
    expect(await again.pending()).toHaveLength(3)
    await again.discard(replayed!.replayedAs)
    expect(await again.pending()).toEqual([])
    expect(await w.client(second, outbox).replayRevoked()).toEqual([])
    expect(w.server.log).toHaveLength(0)
  })

  for (const outcome of ['landed', 'refused'] as const)
    test(`a newer ${outcome} change cannot resurrect a superseded refused replay`, async () => {
      const w = await syncWorld()
      const outbox = createMemorySyncIndex().outbox
      const itemId = newSyncItemId()
      await w.client(w.keys.laptop, outbox).queuePut('files', itemId, canary('old'), {
        path: canaryPath,
      })
      await w.revoke(w.keys.laptop)
      await w.client(w.keys.laptop, outbox).flush()
      const fresh = await generateRelaySigningKeyPair('device')
      await w.approve(fresh)
      const again = w.client(fresh, outbox)
      await again.replayRevoked()
      const refuse = () =>
        w.server.fault({
          action: 'append',
          mode: 'status',
          code: 'SYNC_ENTRY_TOO_LARGE',
          status: 413,
        })
      refuse()
      await again.flush()
      const newer = await again.queuePut('files', itemId, canary('new'), { path: canaryPath })
      if (outcome === 'refused') refuse()
      await again.flush()
      const restarted = w.client(fresh, outbox)
      expect(await restarted.replayRevoked()).toEqual([])
      expect((await restarted.pending()).map((write) => write.entryId)).toEqual(
        outcome === 'refused' ? [newer.entryId] : []
      )
      await restarted.flush()
      if (outcome === 'landed') {
        const item = restarted.fold((await restarted.pull(0)).entries).get(itemId)
        expect(decode(await restarted.getObject(item!.current!))).toBe('new')
        expect(w.server.log.map((entry) => entry.entryId)).toEqual([newer.entryId])
      } else expect(w.server.log).toHaveLength(0)
    })

  test('a newer landed change also retires a replay that never finished queuing', async () => {
    const w = await syncWorld()
    const outbox = createMemorySyncIndex().outbox
    const itemId = newSyncItemId()
    await w.client(w.keys.laptop, outbox).queuePut('files', itemId, canary('old'), {
      path: canaryPath,
    })
    await w.revoke(w.keys.laptop)
    await w.client(w.keys.laptop, outbox).flush()
    const fresh = await generateRelaySigningKeyPair('device')
    await w.approve(fresh)
    w.hold(fresh, [w.ck2])
    const again = w.client(fresh, outbox)
    expect(await codeOf(again.replayRevoked())).toBe('SYNC_KEY_UNAVAILABLE')
    const newer = await again.queuePut('files', itemId, canary('new'), { path: canaryPath })
    await again.flush()
    expect(await again.pending()).toEqual([])
    w.hold(fresh, [w.ck2, w.ck1])
    const restarted = w.client(fresh, outbox)
    expect(await restarted.replayRevoked()).toEqual([])
    await restarted.flush()
    const item = restarted.fold((await restarted.pull(0)).entries).get(itemId)
    expect(decode(await restarted.getObject(item!.current!))).toBe('new')
    expect(w.server.log.map((entry) => entry.entryId)).toEqual([newer.entryId])
  })

  test('the IndexedDB queue lands a replay in one step', async () => {
    const w = await syncWorld()
    const index = createIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_land-1' })
    const old = await w
      .client(w.keys.laptop, index.outbox)
      .queuePut('files', newSyncItemId(), canary(), { path: canaryPath })
    await w.revoke(w.keys.laptop)
    await w.client(w.keys.laptop, index.outbox).flush()
    const fresh = await generateRelaySigningKeyPair('device')
    await w.approve(fresh)
    const again = w.client(fresh, index.outbox)
    const [replayed] = await again.replayRevoked()
    await again.flush()
    expect(await index.outbox.list()).toMatchObject([
      { entryId: old.entryId, landedAs: replayed!.replayedAs, landedSeq: 1 },
    ])
    await deleteIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_land-1' })
  })

  test('a kept key newer than the wraps read now holds the queue and opens nothing', async () => {
    const w = await syncWorld()
    w.hold(w.keys.primary, [w.ck2, w.ck1])
    const primary = w.client(w.keys.primary)
    const itemId = newSyncItemId()
    await primary.putObject('files', itemId, canary('new'), { path: 'new.txt' })
    // The relay now serves the phone only ckv 1, though it kept ckv 2 from an earlier read.
    w.hold(w.keys.phone, [w.ck1])
    const phone = w.client(w.keys.phone, undefined, [w.ck2, w.ck1])
    const pulled = await phone.pull(0)
    expect(pulled.waitingForKey).toBe(true)
    expect(pulled.entries).toEqual([])
    await phone.queuePut('files', newSyncItemId(), canary(), { path: canaryPath })
    expect(await codeOf(phone.flush())).toBe('SYNC_HOLD_FOR_KEYS')
    expect(w.server.log).toHaveLength(1)
    w.hold(w.keys.phone, [w.ck2, w.ck1])
    expect((await phone.flush()).delivered).toHaveLength(1)
    expect(w.server.log.map((entry) => entry.ckv)).toEqual([2, 2])
  })
})
