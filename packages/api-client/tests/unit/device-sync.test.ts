import { describe, expect, test } from 'bun:test'
import {
  generateContentKey,
  importContentKey,
  type ContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  generateRelaySigningKeyPair,
  signAuthorizedSenderKeyring,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { DeviceSyncError, newSyncItemId } from '@adea-ai/runtime-gateway-protocol/device-sync'
import { createDeviceSync, DeviceSyncRequestError } from '../../src/device-sync'

import {
  adeaWorkspaceId,
  workspaceId,
  issuedAt,
  canaryPath,
  canaryBody,
  fakeServer,
} from './device-sync-fake-server'

/** One approved sender in the test keyring. */
const keyringEntry = (key: RelaySigningKeyPair, kind: 'device' | 'session') => ({
  senderKeyId: key.keyId,
  kind,
  principalId: 'user-1',
  ...(kind === 'device' ? { deviceId: 'primary-device' } : {}),
  signingPublicKey: key.publicKey,
  approvedAt: issuedAt,
})

async function world() {
  const primary = await generateRelaySigningKeyPair('device')
  const phone = await generateRelaySigningKeyPair('session')
  const keyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId,
      revision: 1,
      issuedAt,
      primaryDeviceId: 'primary-device',
      primarySigningKeyId: primary.keyId,
      entries: [keyringEntry(primary, 'device'), keyringEntry(phone, 'session')],
    },
    primary
  )
  const ck1 = await importContentKey(1, (await generateContentKey(1)).raw)
  const ck2 = await importContentKey(2, (await generateContentKey(2)).raw)
  let clock = Date.parse('2026-10-31T00:10:00.000Z')
  const now = () => new Date((clock += 1000))
  const server = fakeServer(keyring, now)
  let keys: readonly ContentKey[] = [ck1]
  const client = (
    key: RelaySigningKeyPair,
    contentKeys: () => Promise<readonly ContentKey[]> = async () => keys
  ) =>
    createDeviceSync({
      fetch: server.fetch,
      authHeaders: () => ({ authorization: 'Bearer session-token' }),
      workspaceId: adeaWorkspaceId,
      controlPlaneWorkspaceId: workspaceId,
      signingKey: () => key,
      keyring: () => keyring,
      contentKeys,
      now,
    })
  return {
    server,
    phone: client(phone),
    desktop: client(primary),
    phoneKey: phone,
    ck1,
    ck2,
    /** The primary device's client, holding only the content keys `held` returns. */
    holding: (held: () => readonly ContentKey[]) => client(primary, async () => held()),
    rotate() {
      keys = [ck2, ck1]
    },
  }
}

const code = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    if (error instanceof DeviceSyncError || error instanceof DeviceSyncRequestError)
      return error.code
    throw error
  }
  return 'accepted'
}

describe('createDeviceSync', () => {
  test('puts, pulls, folds and opens an object without the server seeing a name or a byte', async () => {
    const w = await world()
    const itemId = newSyncItemId()
    const put = await w.phone.putObject('files', itemId, canaryBody, {
      path: canaryPath,
      contentType: 'text/plain',
    })
    expect(put.seq).toBe(1)
    expect(w.server.log[0]?.authorKeyId).toBe(w.phoneKey.keyId)

    const pulled = await w.desktop.pull(0)
    expect(pulled.cursor).toBe(1)
    expect(pulled.rejected).toEqual([])
    const state = w.desktop.fold(pulled.entries).get(itemId)
    expect(state?.current?.path).toBe(canaryPath)
    expect(state?.current?.objectId).toBe(put.objectId)
    const opened = await w.desktop.getObject(state!.current!)
    expect(new TextDecoder().decode(opened)).toBe(new TextDecoder().decode(canaryBody))

    const seen =
      JSON.stringify(w.server.log) +
      [...w.server.objects.values()]
        .map((object) => Buffer.from(object.bytes ?? []).toString('latin1'))
        .join('')
    expect(seen).not.toContain('canary')
    for (const request of w.server.requests) {
      expect(request.url).not.toContain('canary')
      // The sign-in goes to Adea only, never to the object store.
      expect(request.headers.has('authorization')).toBe(!request.url.includes('r2.example'))
    }
  })

  test('a concurrent write is a conflict and a delete replaces the heads', async () => {
    const w = await world()
    const itemId = newSyncItemId()
    const first = await w.phone.putObject('files', itemId, canaryBody, {
      path: 'a.txt',
    })
    await w.desktop.pull(0)
    const second = await w.desktop.putObject('files', itemId, new Uint8Array([1, 2]), {
      path: 'a.txt',
      parents: [first.entryId],
    })
    const third = await w.phone.putObject('files', itemId, new Uint8Array([3]), {
      path: 'a.txt',
      parents: [first.entryId],
    })
    let state = w.phone.fold((await w.phone.pull(0)).entries).get(itemId)
    expect(state?.conflicts).toHaveLength(1)
    expect(state?.current?.entryId).toBe(third.entryId)
    expect(state?.conflicts[0]?.entryId).toBe(second.entryId)

    await w.phone.deleteItem('files', itemId, {
      parents: [second.entryId, third.entryId],
    })
    state = w.phone.fold((await w.phone.pull(0)).entries).get(itemId)
    expect(state?.current).toBeUndefined()
    expect(state?.conflicts).toEqual([])
    expect(state?.missingParents).toEqual([])
  })

  test('pages the log to its head and keeps the clock ahead of what it saw', async () => {
    const w = await world()
    for (let index = 0; index < 3; index += 1)
      await w.desktop.putObject('artifacts', newSyncItemId(), new Uint8Array([index]), {
        path: `report-${index}.md`,
      })
    const pulled = await w.phone.pull(0, 1)
    expect(pulled.entries).toHaveLength(3)
    expect(pulled.cursor).toBe(3)
    const after = await w.phone.pull(pulled.cursor)
    expect(after.entries).toEqual([])
    expect(after.cursor).toBe(3)
    const last = pulled.entries.at(-1)!.hlc
    const put = await w.phone.putObject('files', newSyncItemId(), new Uint8Array([9]), {
      path: 'x',
    })
    expect(put.hlc.wallMs).toBeGreaterThanOrEqual(last.wallMs)
    expect(put.hlc.node).toBe(w.phoneKey.keyId)
  })

  test('refuses a rolled-back log and skips an entry the server changed', async () => {
    const w = await world()
    await w.phone.putObject('files', newSyncItemId(), canaryBody, {
      path: 'a',
    })
    await w.phone.putObject('files', newSyncItemId(), canaryBody, {
      path: 'b',
    })
    expect(await code(w.desktop.pull(5))).toBe('SYNC_LOG_ROLLED_BACK')

    const tampered = w.server.log[0]!
    // Change one full character mid-string: the last characters can already be `AA`, or carry only
    // padding bits, and then the decoded bytes would not change.
    const middle = Math.floor(tampered.ciphertext.length / 2)
    const swapped = tampered.ciphertext[middle] === 'A' ? 'B' : 'A'
    tampered.ciphertext =
      tampered.ciphertext.slice(0, middle) + swapped + tampered.ciphertext.slice(middle + 1)
    const pulled = await w.desktop.pull(0)
    expect(pulled.entries).toHaveLength(1)
    expect(pulled.rejected).toEqual([
      { seq: 1, entryId: tampered.entryId, code: 'SYNC_SIGNATURE_INVALID' },
    ])
    expect(pulled.cursor).toBe(2)
  })

  test('refuses a page with a withheld entry, or one that ends while the head is past it', async () => {
    const w = await world()
    for (const path of ['a', 'b', 'c'])
      await w.phone.putObject('files', newSyncItemId(), canaryBody, { path })
    // The middle entry is withheld: the page skips a seq.
    w.server.servePages((page) => ({
      ...page,
      entries: page.entries.filter((entry) => entry.seq !== 2),
    }))
    expect(await code(w.desktop.pull(0))).toBe('SYNC_LOG_TRUNCATED')
    // A page that starts past the cursor is a hole too.
    w.server.servePages((page) => ({ ...page, entries: page.entries.slice(1) }))
    expect(await code(w.desktop.pull(0))).toBe('SYNC_LOG_TRUNCATED')
    // An empty page while the head is past the cursor ends the pull early: refused, never a quiet stop.
    w.server.servePages((page) => ({ ...page, entries: [] }))
    expect(await code(w.desktop.pull(1))).toBe('SYNC_LOG_TRUNCATED')
    // The first page stops after the second entry; the next one is withheld.
    w.server.servePages((page, afterSeq) => (afterSeq >= 2 ? { ...page, entries: [] } : page))
    expect(await code(w.desktop.pull(0, 2))).toBe('SYNC_LOG_TRUNCATED')
    // A whole log reads as before, page by page.
    w.server.servePages(undefined)
    expect((await w.desktop.pull(0, 1)).cursor).toBe(3)
    // A head below the last entry served is a rollback.
    w.server.servePages((page) => ({ ...page, headSeq: 2 }))
    expect(await code(w.desktop.pull(0))).toBe('SYNC_LOG_ROLLED_BACK')
  })

  test('refuses an object the server swapped for another', async () => {
    const w = await world()
    const a = await w.phone.putObject('files', newSyncItemId(), canaryBody, {
      path: 'a',
    })
    const b = await w.phone.putObject('files', newSyncItemId(), new Uint8Array(40), { path: 'b' })
    const versions = [...w.phone.fold((await w.phone.pull(0)).entries).values()]
    const first = versions.find((state) => state.current?.objectId === a.objectId)!.current!
    w.server.objects.set(a.objectId, w.server.objects.get(b.objectId)!)
    expect(await code(w.phone.getObject(first))).toBe('SYNC_DECRYPTION_FAILED')
  })

  test('opens entries sealed under an older content key after a rotation', async () => {
    const w = await world()
    const itemId = newSyncItemId()
    await w.phone.putObject('sessions', itemId, canaryBody, {
      path: 'session-1/0001',
    })
    w.rotate()
    const desktop = (await w.desktop.pull(0)).entries
    expect(desktop[0]?.kind).toBe('put')
    const current = w.desktop.fold(desktop).get(itemId)!.current!
    expect(current.dataKey.ckv).toBe(1)
    expect(await w.desktop.getObject(current)).toEqual(canaryBody)
  })

  test('rewraps a data key under the newest version; the object opens without the old one', async () => {
    const w = await world()
    const itemId = newSyncItemId()
    await w.phone.putObject('artifacts', itemId, canaryBody, { path: 'report.md' })
    expect(await w.desktop.contentKeyVersion()).toBe(1)
    w.rotate()
    expect(await w.desktop.contentKeyVersion()).toBe(2)
    const before = w.desktop.fold((await w.desktop.pull(0)).entries).get(itemId)!.current!
    expect(before.dataKey.ckv).toBe(1)

    const rewrapped = await w.desktop.rewrap('artifacts', itemId, before)
    expect(rewrapped.dataKey.ckv).toBe(2)
    expect(w.server.log.map((entry) => entry.ckv)).toEqual([1, 2])
    // The server sees which object the entry names, never its data key or its item.
    expect(w.server.log[1]?.objectIds).toEqual([before.objectId])
    expect(JSON.stringify(w.server.log[1])).not.toContain(itemId)

    const after = w.desktop.fold((await w.desktop.pull(0)).entries).get(itemId)!.current!
    expect(after.entryId).toBe(before.entryId)
    expect(after.dataKey).toEqual(rewrapped.dataKey)
    const newestOnly = w.holding(() => [w.ck2])
    expect(await newestOnly.getObject(after)).toEqual(canaryBody)
    expect(await code(newestOnly.getObject(before))).toBe('SYNC_KEY_UNAVAILABLE')
    // A data key sealed under a version this client never held cannot be rewrapped by it.
    expect(await code(w.holding(() => [w.ck2]).rewrap('artifacts', itemId, before))).toBe(
      'SYNC_KEY_UNAVAILABLE'
    )
  })

  test('surfaces the server code and works the release and usage routes', async () => {
    const w = await world()
    w.server.fail(409, 'SYNC_KEYRING_UNAVAILABLE')
    const failed = await w.phone.usage().catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(DeviceSyncRequestError)
    expect((failed as DeviceSyncRequestError).code).toBe('SYNC_KEYRING_UNAVAILABLE')
    expect((failed as DeviceSyncRequestError).status).toBe(409)

    const put = await w.phone.putObject('files', newSyncItemId(), canaryBody, {
      path: 'a',
    })
    expect((await w.phone.usage()).usedBytes).toBe(w.server.objects.get(put.objectId)!.size)
    expect(await w.phone.release([put.objectId])).toBe(1)
  })

  test('stops before an entry under a content key it does not hold yet, then resumes', async () => {
    const w = await world()
    const first = await w.phone.putObject('files', newSyncItemId(), canaryBody, { path: 'a' })
    w.rotate()
    // The same writer re-reads its keys before each write, so it seals under the rotated ckv 2.
    const second = await w.phone.putObject('files', newSyncItemId(), canaryBody, { path: 'b' })
    expect(w.server.log.map((entry) => entry.ckv)).toEqual([1, 2])

    let held: readonly ContentKey[] = [w.ck1]
    const reader = w.holding(() => held)
    const waiting = await reader.pull(0)
    expect(waiting.entries.map((entry) => entry.entryId)).toEqual([first.entryId])
    expect(waiting.rejected).toEqual([])
    expect(waiting.waitingForKey).toBe(true)
    expect(waiting.cursor).toBe(first.seq)

    held = [w.ck2, w.ck1]
    const resumed = await reader.pull(waiting.cursor)
    expect(resumed.entries.map((entry) => entry.entryId)).toEqual([second.entryId])
    expect(resumed.rejected).toEqual([])
    expect(resumed.waitingForKey).toBe(false)
    expect(resumed.cursor).toBe(second.seq)
  })
})
