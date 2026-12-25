// Log compaction on the reading side (sync-compaction design 2.5, rollout step 3): a device whose
// cursor Adea pruned past adopts the latest primary-signed checkpoint and reads the tail; every
// way a server could pass off a stale, forged or mismatched checkpoint throws and never reads as
// offline; acknowledgements are best effort, including against a server from before compaction.
import 'fake-indexeddb/auto'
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
import {
  DeviceSyncError,
  generateSyncDataKey,
  newSyncEntryId,
  newSyncItemId,
  newSyncObjectId,
  sealSyncDataKey,
  sealSyncEntry,
  SYNC_LOG_GENERATION,
  type SyncItemState,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

import { createDeviceSync, DeviceSyncRequestError, SYNC_ACK_PAUSE_MS } from '../../src/device-sync'
import {
  createIndexedDbSyncIndex,
  createMemorySyncIndex,
  deleteIndexedDbSyncIndex,
  syncIndexDatabaseName,
} from '../../src/device-sync-store'
import {
  createIndexedSyncedSource,
  createSyncedLibrary,
  syncedConnectionOf,
} from '../../src/synced-library'
import {
  adeaWorkspaceId,
  fakeServer,
  issuedAt,
  workspaceId,
  writeCheckpoint,
} from './device-sync-fake-server'

const entryOf = (key: RelaySigningKeyPair, kind: 'device' | 'session', deviceId?: string) => ({
  senderKeyId: key.keyId,
  kind,
  principalId: 'user-1',
  ...(kind === 'device' ? { deviceId: deviceId ?? 'primary-device' } : {}),
  signingPublicKey: key.publicKey,
  approvedAt: issuedAt,
})

async function world() {
  const primary = await generateRelaySigningKeyPair('device')
  const laptop = await generateRelaySigningKeyPair('device')
  const phone = await generateRelaySigningKeyPair('session')
  const keyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId,
      revision: 1,
      issuedAt,
      primaryDeviceId: 'primary-device',
      primarySigningKeyId: primary.keyId,
      entries: [
        entryOf(primary, 'device'),
        entryOf(laptop, 'device', 'laptop'),
        entryOf(phone, 'session'),
      ],
    },
    primary
  )
  const ck = new Map<number, ContentKey>()
  for (let ckv = 1; ckv <= 3; ckv += 1)
    ck.set(ckv, await importContentKey(ckv, (await generateContentKey(ckv)).raw))
  let newest = 1
  let clock = Date.parse('2026-11-14T00:10:00.000Z')
  const now = () => new Date((clock += 1000))
  const server = fakeServer(keyring, now)
  const held = () => [...ck.values()].filter((key) => key.ckv <= newest).toReversed()
  const client = (
    key: RelaySigningKeyPair,
    options: { keys?: () => readonly ContentKey[]; fetch?: typeof fetch } = {}
  ) => {
    const index = createMemorySyncIndex()
    return createDeviceSync({
      fetch: options.fetch ?? server.fetch,
      workspaceId: adeaWorkspaceId,
      controlPlaneWorkspaceId: workspaceId,
      signingKey: () => key,
      keyring: () => keyring,
      contentKeys: async () => (options.keys ?? held)(),
      outbox: index.outbox,
      now,
    })
  }
  return {
    server,
    ck,
    keys: { primary, laptop, phone },
    client,
    primary: client(primary),
    phone: client(phone),
    rotate(to: number) {
      newest = to
    },
    advance(ms: number) {
      clock += ms
    },
  }
}

type World = Awaited<ReturnType<typeof world>>

/** A folded version, data key aside (a checkpoint seals it again). */
const versionShape = (value: NonNullable<SyncItemState['current']>) => ({
  entryId: value.entryId,
  path: value.path,
  objectId: value.objectId,
  plaintextSha256: value.plaintextSha256,
  authorKeyId: value.authorKeyId,
})

/** What a fold shows of each item, data keys aside. */
function shape(states: Map<string, SyncItemState>) {
  return Object.fromEntries(
    [...states.values()]
      .filter((state) => state.current || state.conflicts.length > 0)
      .map((state) => [
        state.itemId,
        {
          namespace: state.namespace,
          current: state.current ? versionShape(state.current) : null,
          conflicts: state.conflicts
            .map(versionShape)
            .toSorted((a, b) => (a.entryId < b.entryId ? -1 : 1)),
        },
      ])
  )
}

const bytes = (text: string) => new TextEncoder().encode(text)

/** A checkpoint entry the phone signs and the server appends, past every client-side check. */
async function phoneCheckpoint(w: World, throughSeq: number) {
  const partObjectId = newSyncObjectId()
  const entryId = newSyncEntryId()
  const sealed = await sealSyncEntry({
    contentKey: w.ck.get(1)!,
    workspaceId,
    author: w.keys.phone,
    entry: {
      entryVersion: 2,
      entryId,
      kind: 'checkpoint',
      namespace: 'files',
      itemId: newSyncItemId(),
      hlc: { wallMs: Date.parse('2026-11-14T01:00:00.000Z'), counter: 0, node: w.keys.phone.keyId },
      throughSeq,
      prev: null,
      snapshot: {
        plaintextSha256: `sha256:${'0'.repeat(64)}`,
        size: 10,
        parts: [
          {
            objectId: partObjectId,
            dataKey: await sealSyncDataKey(
              w.ck.get(1)!,
              { workspaceId, objectId: partObjectId },
              generateSyncDataKey()
            ),
            plaintextSha256: `sha256:${'0'.repeat(64)}`,
            size: 10,
          },
        ],
      },
      itemCount: 0,
      headCount: 0,
      tombstonesSince: issuedAt,
    },
  })
  const stored = { ...sealed, seq: w.server.log.length + 1, createdAt: issuedAt }
  w.server.log.push(stored)
  return { ...stored, partObjectId }
}

/** A log across all three namespaces, with edits, a conflict, a delete and a rewrap. */
async function busyLog(w: World) {
  const doc = newSyncItemId()
  const gone = newSyncItemId()
  const session = newSyncItemId()
  const artifact = newSyncItemId()
  const first = await w.phone.putObject('files', doc, bytes('v1'), { path: 'notes/doc.md' })
  await w.primary.pull(0)
  // Two writes on the same base: a conflict both sides keep.
  await w.primary.putObject('files', doc, bytes('v2-primary'), {
    path: 'notes/doc.md',
    parents: [first.entryId],
  })
  await w.phone.putObject('files', doc, bytes('v2-phone'), {
    path: 'notes/doc.md',
    parents: [first.entryId],
  })
  const removed = await w.phone.putObject('files', gone, bytes('soon gone'), { path: 'tmp.txt' })
  await w.phone.deleteItem('files', gone, { parents: [removed.entryId] })
  await w.primary.putObject('sessions', session, bytes('{"events":[]}'), {
    path: 'sessions/s1/0001.json',
  })
  const art = await w.phone.putObject('artifacts', artifact, bytes('<svg/>'), {
    path: 'artifacts/a.svg',
  })
  // A rotation, and the primary's rewrap of a live object.
  w.rotate(2)
  const live = await w.primary.pull(0)
  const state = w.primary.fold(live.entries).get(artifact)!.current!
  await w.primary.rewrap('artifacts', artifact, { objectId: art.objectId, dataKey: state.dataKey })
  return { doc, gone, session, artifact }
}

const codeOf = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    if (error instanceof DeviceSyncError || error instanceof DeviceSyncRequestError) {
      // Never shown as a connection state: a tampered log throws.
      expect(
        error instanceof DeviceSyncError ? syncedConnectionOf(error) : undefined
      ).toBeUndefined()
      return error.code
    }
    throw error
  }
  return 'accepted'
}

describe('reading a compacted log', () => {
  test('a new device bootstraps from the checkpoint to exactly what the full log folds', async () => {
    const w = await world()
    const items = await busyLog(w)
    const checkpoint = await writeCheckpoint(w.primary, {
      primarySigningKeyId: w.keys.primary.keyId,
      prev: null,
    })
    // The tail after the checkpoint: one more edit and one more item.
    const tail = await w.phone.putObject('files', newSyncItemId(), bytes('after'), {
      path: 'after.md',
    })
    const full = await w.client(w.keys.laptop).pull(0)
    const expected = shape(w.primary.fold(full.entries))
    expect(Object.keys(expected)).toContain(items.doc)

    w.server.prune(checkpoint.throughSeq)
    const laptop = w.client(w.keys.laptop)
    const pulled = await laptop.pull(0)
    expect(pulled.base?.throughSeq).toBe(checkpoint.throughSeq)
    expect(pulled.cursor).toBe(tail.seq)
    // Only the tail was read from the log; the checkpoint entry itself is stepped past.
    expect(pulled.sealed.map((entry) => entry.seq)).toEqual(
      w.server.log.filter((entry) => entry.seq > checkpoint.throughSeq).map((entry) => entry.seq)
    )
    expect(pulled.rejected).toEqual([])
    const folded = laptop.fold([...pulled.base!.heads, ...pulled.entries])
    expect(shape(folded)).toEqual(expected)
    expect(folded.get(items.gone)?.current).toBeUndefined()
    // The conflict survives, and every live object opens under the version it was resealed to.
    expect(folded.get(items.doc)!.conflicts).toHaveLength(1)
    for (const state of folded.values())
      for (const version of [state.current, ...state.conflicts])
        if (version) expect((await laptop.getObject(version)).byteLength).toBeGreaterThan(0)
    // Each head records the seq it was read at, never past what the checkpoint covers.
    for (const head of pulled.base!.heads)
      expect(pulled.base!.headSeqs[head.entryId]).toBeLessThanOrEqual(checkpoint.throughSeq)
  })

  test('a device behind the floor delivers its queued write as a concurrent version', async () => {
    const w = await world()
    const itemId = newSyncItemId()
    const base = await w.primary.putObject('files', itemId, bytes('base'), { path: 'plan.md' })
    const laptop = w.client(w.keys.laptop)
    const seen = await laptop.pull(0)
    // The laptop edits offline on the head it saw...
    await laptop.queuePut('files', itemId, bytes('laptop edit'), {
      path: 'plan.md',
      parents: [base.entryId],
    })
    // ...while the primary edits too, checkpoints and the server prunes past the laptop.
    const mine = await w.primary.putObject('files', itemId, bytes('primary edit'), {
      path: 'plan.md',
      parents: [base.entryId],
    })
    const checkpoint = await writeCheckpoint(w.primary, {
      primarySigningKeyId: w.keys.primary.keyId,
      prev: null,
    })
    w.server.prune(checkpoint.throughSeq)
    expect(seen.cursor).toBeLessThan(w.server.floor())
    const flushed = await laptop.flush()
    expect(flushed.delivered).toHaveLength(1)
    const pulled = await laptop.pull(seen.cursor)
    expect(pulled.base).toBeDefined()
    const state = laptop.fold([...pulled.base!.heads, ...pulled.entries]).get(itemId)!
    const versions = [state.current!, ...state.conflicts].map((version) => version.entryId)
    expect(versions.toSorted()).toEqual([mine.entryId, flushed.delivered[0]!.entryId].toSorted())
  })

  test('a stale, pruned-past, forged or mismatched checkpoint throws, never as offline', async () => {
    const w = await world()
    await busyLog(w)
    const first = await writeCheckpoint(w.primary, {
      primarySigningKeyId: w.keys.primary.keyId,
      prev: null,
    })
    await w.phone.putObject('files', newSyncItemId(), bytes('more'), { path: 'more.md' })
    const laptop = w.client(w.keys.laptop)
    const ahead = await laptop.pull(0)
    w.server.prune(first.throughSeq)

    // An old checkpoint for a device already past it: a rollback (the server lies about its
    // floor, or the assertion would refuse it as pruned past first).
    w.server.prune(ahead.cursor)
    w.server.serveCheckpointOnce((answer) => ({ ...answer, floorSeq: first.throughSeq }))
    expect(await codeOf(w.client(w.keys.laptop).pull(ahead.cursor - 1))).toBe(
      'SYNC_LOG_ROLLED_BACK'
    )

    // The floor past every checkpoint: data the server dropped.
    expect(await codeOf(w.client(w.keys.laptop).pull(0))).toBe('SYNC_CHECKPOINT_INVALID')

    // No checkpoint at all while the log is pruned.
    w.server.serveCheckpointOnce((answer) => ({ ...answer, checkpoint: null, previous: null }))
    expect(await codeOf(w.client(w.keys.laptop).pull(0))).toBe('SYNC_CHECKPOINT_INVALID')
  })

  test('a checkpoint not written by the primary, or one whose registration differs, is refused', async () => {
    const w = await world()
    await busyLog(w)
    const real = await writeCheckpoint(w.primary, {
      primarySigningKeyId: w.keys.primary.keyId,
      prev: null,
    })
    w.server.prune(real.throughSeq)
    // Registration fields that differ from the sealed body.
    for (const tamper of [
      (c: Record<string, unknown>) => ({ ...c, throughSeq: real.throughSeq - 1 }),
      (c: Record<string, unknown>) => ({ ...c, prevEntryId: c.entryId }),
      (c: Record<string, unknown>) => ({ ...c, partObjectIds: [...(c.objectIds as string[])] }),
    ]) {
      w.server.serveCheckpointOnce((answer) => ({
        ...answer,
        checkpoint: tamper(answer.checkpoint as Record<string, unknown>),
      }))
      expect(await codeOf(w.client(w.keys.laptop).pull(0))).toBe('SYNC_CHECKPOINT_INVALID')
    }
    // A checkpoint entry signed by another key, registered by a server that skipped the worker's
    // primary check: the client refuses to write one, and readers refuse one written anyway.
    const phone = w.client(w.keys.phone)
    expect(
      await codeOf(
        writeCheckpoint(phone, {
          primarySigningKeyId: w.keys.primary.keyId,
          prev: { entryId: real.entryId, throughSeq: real.throughSeq },
        })
      )
    ).toBe('SYNC_AUTHOR_NOT_PRIMARY')
    const { partObjectId, ...forged } = await phoneCheckpoint(w, real.throughSeq)
    w.server.checkpoints.push({
      ...forged,
      throughSeq: real.throughSeq,
      prevEntryId: null,
      partObjectIds: [],
      registeredAt: issuedAt,
    })
    expect(await codeOf(w.client(w.keys.laptop).pull(0))).toBe('SYNC_AUTHOR_NOT_PRIMARY')
    // Nothing was downloaded for it: the entry is checked before its snapshot is fetched.
    expect(w.server.requests.some((request) => request.url.endsWith(partObjectId))).toBe(false)
    // Re-attributed to the phone, the primary's real one no longer verifies at all.
    w.server.checkpoints.pop()
    w.server.serveCheckpointOnce((answer) => ({
      ...answer,
      checkpoint: { ...(answer.checkpoint as object), authorKeyId: w.keys.phone.keyId },
    }))
    expect(await codeOf(w.client(w.keys.laptop).pull(0))).toBe('SYNC_SIGNATURE_INVALID')
  })

  test("a checkpoint entry read in the tail is stepped past; another key's is refused", async () => {
    const w = await world()
    await busyLog(w)
    await writeCheckpoint(w.primary, {
      primarySigningKeyId: w.keys.primary.keyId,
      prev: null,
      register: false,
    })
    const forged = await phoneCheckpoint(w, 1)
    const pulled = await w.client(w.keys.laptop).pull(0)
    expect(pulled.rejected).toEqual([
      { seq: forged.seq, entryId: forged.entryId, code: 'SYNC_AUTHOR_NOT_PRIMARY' },
    ])
    expect(pulled.cursor).toBe(w.server.log.length)
    expect(pulled.entries.some((entry) => (entry as { kind: string }).kind === 'checkpoint')).toBe(
      false
    )
  })

  test('a device that missed more rotations than the relay keeps converges once pruned (G1)', async () => {
    const w = await world()
    const itemId = newSyncItemId()
    await w.primary.putObject('files', itemId, bytes('under ckv 1'), { path: 'old.md' })
    w.rotate(3)
    const checkpoint = await writeCheckpoint(w.primary, {
      primarySigningKeyId: w.keys.primary.keyId,
      prev: null,
    })
    // The laptop holds only the newest version; the put at seq 1 is sealed under ckv 1.
    const newestOnly = () => [w.ck.get(3)!]
    const laptop = w.client(w.keys.laptop, { keys: newestOnly })
    const stuck = await laptop.pull(0)
    expect(stuck.waitingForKey).toBe(true)
    expect(stuck.cursor).toBe(0)
    w.server.prune(checkpoint.throughSeq)
    const pulled = await laptop.pull(0)
    expect(pulled.waitingForKey).toBe(false)
    const state = laptop.fold([...pulled.base!.heads, ...pulled.entries]).get(itemId)!
    expect(state.current!.dataKey.ckv).toBe(3)
    expect(new TextDecoder().decode(await laptop.getObject(state.current!))).toBe('under ckv 1')
  })
})

describe('a deleted copy', () => {
  test('only a manager deletes it, and a repeat finds nothing left', async () => {
    const w = await world()
    await busyLog(w)
    expect(await codeOf(w.phone.erase())).toBe('SYNC_AUTHOR_NOT_PRIMARY')
    expect(w.server.log.length).toBeGreaterThan(0)
    const stored = w.server.objects.size
    expect(await w.primary.erase()).toEqual({
      releasedObjects: stored,
      headSeq: SYNC_LOG_GENERATION,
    })
    expect(w.server.objects.size).toBe(0)
    expect(await w.primary.erase()).toMatchObject({ releasedObjects: 0 })
  })

  test('a device that read it is told, a new one just starts, and both read what came after', async () => {
    const w = await world()
    await busyLog(w)
    const { cursor } = await w.phone.pull(0)
    await w.primary.erase()
    // Nothing was written since: the log is empty, and a new device sees nothing special in that.
    expect(await w.phone.pull(cursor)).toMatchObject({
      erased: true,
      entries: [],
      cursor: SYNC_LOG_GENERATION,
    })
    const fresh = await w.client(w.keys.laptop).pull(0)
    expect(fresh).toMatchObject({ entries: [], cursor: SYNC_LOG_GENERATION })
    expect(fresh.erased).toBeUndefined()

    await w.primary.putObject('files', newSyncItemId(), bytes('new'), { path: 'new.md' })
    const paths = (pull: Awaited<ReturnType<typeof w.phone.pull>>) =>
      [...(pull.base?.heads ?? []), ...pull.entries].map((entry) =>
        entry.kind === 'put' ? entry.path : entry.kind
      )
    // Twice deleted is deleted, however late a device reads, also past a new checkpoint.
    const late = await w.phone.pull(cursor)
    expect(late.erased).toBe(true)
    expect(paths(late)).toEqual(['new.md'])
    const checkpoint = await writeCheckpoint(w.primary, {
      primarySigningKeyId: w.keys.primary.keyId,
      prev: null,
    })
    w.server.prune(checkpoint.throughSeq)
    const later = await w.phone.pull(cursor)
    expect(later.erased).toBe(true)
    expect(paths(later)).toEqual(['new.md'])
    // Up to date again, the next read is an ordinary one.
    expect((await w.phone.pull(later.cursor)).erased).toBeUndefined()
  })

  test('a log cut short is still a rollback, not a deleted copy', async () => {
    const w = await world()
    await busyLog(w)
    const { cursor } = await w.phone.pull(0)
    w.server.servePages(() => ({ entries: [], headSeq: 0 }))
    expect(await codeOf(w.phone.pull(cursor))).toBe('SYNC_LOG_ROLLED_BACK')
  })

  for (const storage of ['memory', 'IndexedDB'] as const)
    test(`${storage}: a library drops what it kept, in every tab and after a reload`, async () => {
      const w = await world()
      const controlPlaneWorkspaceId = `wsp_erased-${storage}`
      const index =
        storage === 'memory'
          ? createMemorySyncIndex()
          : createIndexedDbSyncIndex({ controlPlaneWorkspaceId })
      const open = () =>
        createSyncedLibrary(
          createIndexedSyncedSource({ sync: w.client(w.keys.laptop), log: index.log })
        )
      await busyLog(w)
      // Kept with a checkpoint, so there is a base to drop too.
      const checkpoint = await writeCheckpoint(w.primary, {
        primarySigningKeyId: w.keys.primary.keyId,
        prev: null,
      })
      w.server.prune(checkpoint.throughSeq)
      const [one, two] = [open(), open()]
      expect((await one.refresh()).items.length).toBeGreaterThan(0)
      expect((await two.refresh()).items.length).toBeGreaterThan(0)
      expect((await index.log.read()).base).toBeDefined()

      await w.primary.erase()
      await w.primary.putObject('artifacts', newSyncItemId(), bytes('new'), { path: 'new.md' })
      for (const library of [one, two, open()])
        expect((await library.refresh()).items.map((item) => item.name)).toEqual(['new.md'])
      const kept = await index.log.read()
      expect(kept.base).toBeUndefined()
      expect(kept.entries).toHaveLength(1)
      if (storage === 'IndexedDB') await deleteIndexedDbSyncIndex({ controlPlaneWorkspaceId })
    })
})

test('oversized storage streams are cancelled before buffering for objects and checkpoint parts', async () => {
  for (const checkpointRead of [false, true]) {
    const w = await world()
    const itemId = newSyncItemId()
    await w.primary.putObject('files', itemId, bytes('small'), { path: 'small.txt' })
    const current = w.primary.fold((await w.primary.pull(0)).entries).get(itemId)!.current!
    if (checkpointRead) {
      const checkpoint = await writeCheckpoint(w.primary, {
        primarySigningKeyId: w.keys.primary.keyId,
        prev: null,
      })
      w.server.prune(checkpoint.throughSeq)
    }
    let cancelled = false
    let chunks = 0
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input), 'https://octy.ink')
      if (url.hostname !== 'r2.example' || init?.method !== 'GET')
        return w.server.fetch(input, init)
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            chunks += 1
            controller.enqueue(new Uint8Array(1024 * 1024))
            return new Promise(() => {})
          },
          cancel() {
            cancelled = true
          },
        })
      )
    }
    const reader = w.client(w.keys.laptop, { fetch })
    expect(await codeOf(checkpointRead ? reader.pull(0) : reader.getObject(current))).toBe(
      'SYNC_BLOB_INVALID'
    )
    expect(cancelled).toBe(true)
    expect(chunks).toBeLessThanOrEqual(2)
  }
})

test('a declared object beyond the protocol limit is refused before contacting storage', async () => {
  const w = await world()
  const itemId = newSyncItemId()
  await w.primary.putObject('files', itemId, bytes('small'), { path: 'small.txt' })
  const current = w.primary.fold((await w.primary.pull(0)).entries).get(itemId)!.current!
  let contactedStorage = false
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), 'https://octy.ink')
    if (url.hostname === 'r2.example' && init?.method === 'GET') contactedStorage = true
    const response = await w.server.fetch(input, init)
    if (!url.pathname.endsWith('/sync/downloads')) return response
    const body = (await response.json()) as { downloads: { size: number }[] }
    body.downloads[0]!.size = Number.MAX_SAFE_INTEGER
    return Response.json(body)
  }
  const reader = w.client(w.keys.laptop, { fetch })
  expect(await codeOf(reader.getObject(current))).toBe('SYNC_BLOB_INVALID')
  expect(contactedStorage).toBe(false)
})

test('a checkpoint part must match its signed size before contacting storage', async () => {
  const w = await world()
  await w.primary.putObject('files', newSyncItemId(), bytes('small'), { path: 'small.txt' })
  const checkpoint = await writeCheckpoint(w.primary, {
    primarySigningKeyId: w.keys.primary.keyId,
    prev: null,
  })
  w.server.prune(checkpoint.throughSeq)
  let contactedStorage = false
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), 'https://octy.ink')
    if (url.hostname === 'r2.example' && init?.method === 'GET') contactedStorage = true
    const response = await w.server.fetch(input, init)
    if (!url.pathname.endsWith('/sync/downloads')) return response
    const body = (await response.json()) as { downloads: { size: number }[] }
    body.downloads[0]!.size += 1
    return Response.json(body)
  }
  expect(await codeOf(w.client(w.keys.laptop, { fetch }).pull(0))).toBe('SYNC_BLOB_INVALID')
  expect(contactedStorage).toBe(false)
})

describe('acknowledgements', () => {
  test('sent once the cursor moved, never twice for the same seq', async () => {
    const w = await world()
    await w.phone.putObject('files', newSyncItemId(), bytes('x'), { path: 'x.md' })
    const laptop = w.client(w.keys.laptop)
    const pulled = await laptop.pull(0)
    expect(await laptop.ack(pulled.cursor)).toBe(true)
    expect(await laptop.ack(pulled.cursor)).toBe(false)
    expect(await laptop.ack(0)).toBe(false)
    expect(w.server.acks).toEqual([{ readerKeyId: w.keys.laptop.keyId, appliedSeq: 1 }])
  })

  for (const mode of [404, 503] as const)
    test(`a server from before compaction (${mode}) leaves the ack a quiet no-op`, async () => {
      const w = await world()
      await w.phone.putObject('files', newSyncItemId(), bytes('x'), { path: 'x.md' })
      w.server.compactionRoutes(mode)
      const laptop = w.client(w.keys.laptop)
      const pulled = await laptop.pull(0)
      expect(pulled.base).toBeUndefined()
      const before = w.server.requests.length
      expect(await laptop.ack(pulled.cursor)).toBe(false)
      expect(w.server.requests.length).toBe(before + 1)
      // Paused: the next rounds send nothing until the pause is over.
      await w.phone.putObject('files', newSyncItemId(), bytes('y'), { path: 'y.md' })
      const next = await laptop.pull(pulled.cursor)
      const after = w.server.requests.length
      expect(await laptop.ack(next.cursor)).toBe(false)
      expect(w.server.requests.length).toBe(after)
      // Once the server has the route, the next ack after the pause lands.
      w.server.compactionRoutes('on')
      w.advance(SYNC_ACK_PAUSE_MS)
      expect(await laptop.ack(next.cursor)).toBe(true)
      expect(w.server.acks.at(-1)?.appliedSeq).toBe(next.cursor)
    })

  test('offline, the ack fails quietly and the next one tries again', async () => {
    const w = await world()
    await w.phone.putObject('files', newSyncItemId(), bytes('x'), { path: 'x.md' })
    let offline = false
    const laptop = w.client(w.keys.laptop, {
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (offline) throw new TypeError('fetch failed')
        return w.server.fetch(input, init)
      }) as typeof fetch,
    })
    const pulled = await laptop.pull(0)
    offline = true
    expect(await laptop.ack(pulled.cursor)).toBe(false)
    offline = false
    expect(await laptop.ack(pulled.cursor)).toBe(true)
  })
})

/** Leaves a sync index database as a build before the `base` store (version 1) left it. */
async function v1Index(name: string, cursor: number) {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    request.addEventListener('upgradeneeded', () => {
      const db = request.result
      db.createObjectStore('log', { keyPath: 'seq' })
      db.createObjectStore('meta', { keyPath: 'key' })
      db.createObjectStore('outbox', { keyPath: 'entryId' }).createIndex('order', 'order')
    })
    request.addEventListener('success', () => {
      const db = request.result
      const transaction = db.transaction(['meta', 'log'], 'readwrite')
      transaction.objectStore('meta').put({ key: 'log', cursor, nextOrder: 1 })
      transaction.objectStore('log').put({ seq: cursor, entryId: 'sen_kept' })
      transaction.addEventListener('complete', () => {
        db.close()
        resolve()
      })
      transaction.addEventListener('error', () => reject(transaction.error))
    })
    request.addEventListener('error', () => reject(request.error))
  })
}

describe('the index after compaction', () => {
  test('an upgrade from version 1 keeps the cursor and the entries', async () => {
    await v1Index(syncIndexDatabaseName('wsp_upgrade-1'), 7)
    const index = createIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_upgrade-1' })
    expect(await index.log.cursor()).toBe(7)
    const kept = await index.log.read()
    expect(kept.base).toBeUndefined()
    expect(kept.entries.map((entry) => entry.seq)).toEqual([7])
    await deleteIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_upgrade-1' })
  })

  for (const storage of ['memory', 'IndexedDB'] as const)
    test(`${storage}: a rebase replaces the kept log in one step and refuses to go back`, async () => {
      const w = await world()
      await busyLog(w)
      const checkpoint = await writeCheckpoint(w.primary, {
        primarySigningKeyId: w.keys.primary.keyId,
        prev: null,
      })
      await w.phone.putObject('files', newSyncItemId(), bytes('tail'), { path: 'tail.md' })
      const index =
        storage === 'memory'
          ? createMemorySyncIndex()
          : createIndexedDbSyncIndex({ controlPlaneWorkspaceId: `wsp_rebase-${storage}` })
      const laptop = w.client(w.keys.laptop)
      const full = await laptop.pull(0)
      await index.log.append({ cursor: full.cursor, entries: full.sealed })
      w.server.prune(checkpoint.throughSeq)
      const adopted = await w.client(w.keys.laptop).pull(0)
      const base = { checkpoint: adopted.base!.checkpoint, parts: adopted.base!.parts }
      // A rebase behind the stored cursor is refused and changes nothing.
      expect(
        await index.log.rebase({ cursor: full.cursor - 1, base, entries: adopted.sealed }).then(
          () => 'accepted',
          (error: Error) => error.message
        )
      ).toBe('SYNC_INDEX_ROLLED_BACK')
      expect((await index.log.read()).entries).toHaveLength(full.sealed.length)
      await index.log.rebase({ cursor: adopted.cursor, base, entries: adopted.sealed })
      const kept = await index.log.read()
      expect(kept.cursor).toBe(adopted.cursor)
      expect(kept.base?.checkpoint.entryId).toBe(checkpoint.entryId)
      expect(kept.entries.map((entry) => entry.seq)).toEqual(
        adopted.sealed.map((entry) => entry.seq)
      )
      // What it keeps is ciphertext only: no path, name or content.
      const text =
        JSON.stringify({ ...kept, base: { checkpoint: kept.base!.checkpoint } }) +
        kept.base!.parts.map((part) => Buffer.from(part).toString('latin1')).join('')
      for (const canary of ['notes/doc.md', 'tail.md', 'v2-phone', 'soon gone']) {
        expect(text).not.toContain(canary)
      }
      await index.clear()
      expect((await index.log.read()).base).toBeUndefined()
      if (storage === 'IndexedDB')
        await deleteIndexedDbSyncIndex({ controlPlaneWorkspaceId: `wsp_rebase-${storage}` })
    })

  test('a browser library adopts the checkpoint, keeps it, restores from it offline, and acknowledges after saving', async () => {
    const w = await world()
    const items = await busyLog(w)
    let offline = false
    const transport = (async (input: string | URL | Request, init?: RequestInit) => {
      if (offline) throw new TypeError('fetch failed')
      return w.server.fetch(input, init)
    }) as typeof fetch
    const index = createIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_library-1' })
    const reader = () => w.client(w.keys.laptop, { fetch: transport })
    const library = createSyncedLibrary(
      createIndexedSyncedSource({ sync: reader(), log: index.log, acknowledge: true })
    )
    const before = await library.refresh()
    expect(w.server.acks.at(-1)).toEqual({
      readerKeyId: w.keys.laptop.keyId,
      appliedSeq: w.server.log.length,
    })
    // Written while this browser is away: one more item, a checkpoint over it, and a tail.
    await w.phone.putObject('files', newSyncItemId(), bytes('away'), { path: 'away.md' })
    const checkpoint = await writeCheckpoint(w.primary, {
      primarySigningKeyId: w.keys.primary.keyId,
      prev: null,
    })
    await w.phone.putObject('files', newSyncItemId(), bytes('tail'), { path: 'tail.md' })
    // Pruned past this browser's cursor: the next refresh adopts the checkpoint.
    w.server.prune(checkpoint.throughSeq)
    const after = await library.refresh()
    const names = (snapshot: typeof after) =>
      snapshot.items.map((item) => `${item.kind}:${item.name}:${item.conflict}`).toSorted()
    expect(names(after)).toEqual(
      [...names(before), 'files:away.md:false', 'files:tail.md:false'].toSorted()
    )
    expect((await index.log.read()).base?.checkpoint.entryId).toBe(checkpoint.entryId)
    expect(w.server.acks.at(-1)?.appliedSeq).toBe(w.server.log.length)
    // A reload while offline lists the same items from the kept checkpoint and tail.
    offline = true
    const reloaded = createSyncedLibrary(
      createIndexedSyncedSource({ sync: reader(), log: index.log, acknowledge: true })
    )
    await reloaded.refresh().catch(() => undefined)
    expect(names(reloaded.kept()!)).toEqual(names(after))
    expect(reloaded.kept()!.connection).toBe('offline')
    void items
    await deleteIndexedDbSyncIndex({ controlPlaneWorkspaceId: 'wsp_library-1' })
  })

  test('nothing is acknowledged without a durable save, or by an index that keeps none', async () => {
    const w = await world()
    await w.phone.putObject('files', newSyncItemId(), bytes('x'), { path: 'x.md' })
    const memory = createMemorySyncIndex()
    await createSyncedLibrary(
      createIndexedSyncedSource({ sync: w.client(w.keys.laptop), log: memory.log })
    ).refresh()
    expect(w.server.acks).toEqual([])
    const failing = {
      ...memory.log,
      append: async () => {
        throw new Error('SYNC_INDEX_UNAVAILABLE')
      },
    }
    await createSyncedLibrary(
      createIndexedSyncedSource({ sync: w.client(w.keys.laptop), log: failing, acknowledge: true })
    )
      .refresh()
      .catch(() => undefined)
    expect(w.server.acks).toEqual([])
  })
})
