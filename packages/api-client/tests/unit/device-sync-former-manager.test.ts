// A device taken off the keyring's managers but not revoked (control-plane audit 2026-12-03, R1):
// its sync acts from while it managed keep counting, but a rewrap or checkpoint it makes under a
// content key version created after it stopped managing is refused. Sync entries carry no keyring
// revision, so the reader bounds them by the revision each version existed at, from its wraps.
import { describe, expect, test } from 'bun:test'
import {
  contentKeyWrapSigners,
  generateContentKey,
  importContentKey,
  wrapContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  certifyKeyringManagers,
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  keyringDigest,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKey,
  type AuthorizedSenderKeyring,
  type KeyringManager,
  type ManagedSenderKeyringBody,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { DeviceSyncError, newSyncItemId } from '@adea-ai/runtime-gateway-protocol/device-sync'

import {
  createDeviceSync,
  DeviceSyncRequestError,
  syncManagerActCounts,
  unwrapSyncContentKeys,
  type SyncContentKey,
} from '../../src/device-sync'
import { syncSnapshotItems } from '../../src/synced-library'
import {
  adeaWorkspaceId,
  canaryBody,
  canaryPath,
  fakeServer,
  issuedAt,
  workspaceId,
  writeCheckpoint,
} from './device-sync-fake-server'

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

const manager = (key: RelaySigningKeyPair, deviceId: string): KeyringManager => ({
  deviceId,
  signingKeyId: key.keyId,
  signingPublicKey: key.publicKey,
})

/**
 * Revision 3 (version 1): the genesis device alone. Revision 4: the genesis device makes the laptop
 * a manager beside itself. Revision 6: the laptop takes the genesis device off the managers without
 * revoking it, so its term ends at 6. Revision 7: unchanged managers.
 */
async function demotedWorld() {
  const genesis = await generateRelaySigningKeyPair('device')
  const laptop = await generateRelaySigningKeyPair('device')
  const stranger = await generateRelaySigningKeyPair('device')
  const encryption = await generateRelayEncryptionKeyPair()
  const entry = (key: RelaySigningKeyPair, deviceId: string): AuthorizedSenderKey => ({
    senderKeyId: key.keyId,
    kind: 'device',
    principalId: 'user-1',
    deviceId,
    signingPublicKey: key.publicKey,
    encryptionKeyId: encryption.keyId,
    encryptionPublicKey: encryption.publicKey,
    approvedAt: issuedAt,
  })
  const entries = [entry(genesis, 'genesis'), entry(laptop, 'laptop'), entry(stranger, 'stranger')]
  const v1 = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId,
      revision: 3,
      issuedAt,
      primaryDeviceId: 'genesis',
      primarySigningKeyId: genesis.keyId,
      entries,
    },
    genesis
  )
  const c0 = await certifyKeyringManagers({
    keyring: v1,
    revision: 4,
    managers: [manager(genesis, 'genesis'), manager(laptop, 'laptop')],
    signer: genesis,
  })
  const body = (
    revision: number,
    previous: AuthorizedSenderKeyring,
    chain: ManagedSenderKeyringBody['managerChain'],
    signer: RelaySigningKeyPair
  ): Promise<ManagedSenderKeyringBody> =>
    keyringDigest(previous).then((digest) => ({
      keyringVersion: 2,
      workspaceId,
      revision,
      previousKeyringDigest: digest,
      issuedAt,
      genesisDeviceId: 'genesis',
      genesisSigningKeyId: genesis.keyId,
      signerKeyId: signer.keyId,
      managerChain: [...chain],
      entries,
    }))
  const r4 = await signAuthorizedSenderKeyring(await body(4, v1, [c0], genesis), genesis)
  const c1 = await certifyKeyringManagers({
    keyring: r4,
    revision: 6,
    managers: [manager(laptop, 'laptop')],
    signer: laptop,
  })
  const r6 = await signAuthorizedSenderKeyring(await body(6, r4, [c0, c1], laptop), laptop)
  const r7 = await signAuthorizedSenderKeyring(await body(7, r6, [c0, c1], laptop), laptop)
  return { genesis, laptop, stranger, encryption, v1, r4, r6, r7 }
}

// Version 1 made at revision 3, version 2 at revision 5 (the genesis device still managed),
// version 3 at revision 7 (after it stopped).
const made = new Map([
  [1, 3],
  [2, 5],
  [3, 7],
])
const contentKeyRevision = (ckv: number) => made.get(ckv)

describe('syncManagerActCounts', () => {
  test("a former manager's act counts only under versions made before it stopped", async () => {
    const w = await demotedWorld()
    for (const keyring of [w.r6, w.r7]) {
      expect(syncManagerActCounts(keyring, w.genesis.keyId, [1, 2], contentKeyRevision)).toBe(true)
      expect(syncManagerActCounts(keyring, w.genesis.keyId, [3], contentKeyRevision)).toBe(false)
      expect(syncManagerActCounts(keyring, w.genesis.keyId, [2, 3], contentKeyRevision)).toBe(false)
      // A version the reader cannot place, or no way to place one.
      expect(syncManagerActCounts(keyring, w.genesis.keyId, [4], contentKeyRevision)).toBe(false)
      expect(syncManagerActCounts(keyring, w.genesis.keyId, [1])).toBe(false)
      // A current manager's always counts; a device that never managed never does.
      expect(syncManagerActCounts(keyring, w.laptop.keyId, [3])).toBe(true)
      expect(syncManagerActCounts(keyring, w.stranger.keyId, [1], contentKeyRevision)).toBe(false)
    }
    // While the genesis device manages, its acts count under any version.
    expect(syncManagerActCounts(w.r4, w.genesis.keyId, [3])).toBe(true)
    // A version 1 keyring: its primary only.
    expect(syncManagerActCounts(w.v1, w.genesis.keyId, [3])).toBe(true)
    expect(syncManagerActCounts(w.v1, w.laptop.keyId, [1], contentKeyRevision)).toBe(false)
  })
})

describe('unwrapSyncContentKeys', () => {
  test('places each version at its wrap revision and prefers a current manager', async () => {
    const w = await demotedWorld()
    const raw = new Map<number, Uint8Array>()
    for (const ckv of [1, 2, 3]) raw.set(ckv, (await generateContentKey(ckv)).raw)
    // What a signer could sign at a given revision: a keyring object at that revision.
    const wrap = (
      signer: RelaySigningKeyPair,
      ckv: number,
      revision: number,
      createdInRevision?: number
    ) =>
      wrapContentKey({
        contentKey: { ckv, raw: raw.get(ckv)! },
        keyring: { ...(signer === w.genesis ? w.r4 : w.r7), revision } as AuthorizedSenderKeyring,
        recipientKeyId: w.stranger.keyId,
        signer,
        now: new Date(issuedAt),
        ...(createdInRevision === undefined ? {} : { createdInRevision }),
      })
    const formerAt5 = await wrap(w.genesis, 2, 5)
    const formerLate = await wrap(w.genesis, 3, 7)
    const wraps = [
      await wrap(w.genesis, 1, 4, 3),
      formerAt5,
      await wrap(w.laptop, 2, 7),
      formerLate,
      await wrap(w.laptop, 3, 7),
    ]
    const { keys, verified } = await unwrapSyncContentKeys(wraps, {
      signers: contentKeyWrapSigners(w.r7),
      workspaceId,
      recipientKeyId: w.stranger.keyId,
      encryptionPrivateKey: w.encryption.privateKey,
    })
    expect(keys.map((key) => [key.ckv, key.existedAtRevision])).toEqual([
      [3, 7],
      // The laptop's wrap of version 2 is taken over the former manager's earlier claim.
      [2, 7],
      // Its createdInRevision, not the revision of the wrap.
      [1, 3],
    ])
    // The former manager's wrap from after it stopped managing does not open.
    expect(verified).toContain(formerAt5)
    expect(verified).not.toContain(formerLate)
    expect(verified).toHaveLength(4)
  })
})

async function syncWorld() {
  const w = await demotedWorld()
  const ck = new Map<number, SyncContentKey>()
  for (const ckv of [1, 2, 3])
    ck.set(ckv, await importContentKey(ckv, (await generateContentKey(ckv)).raw))
  let clock = Date.parse('2026-10-31T00:10:00.000Z')
  const now = () => new Date((clock += 1000))
  // The server checks each request against the newest keyring: both devices are live in it.
  const server = fakeServer(w.r7, now)
  const upTo = (n: number) => [...ck.values()].filter((key) => key.ckv <= n).toReversed()
  const client = (
    key: RelaySigningKeyPair,
    keyring: AuthorizedSenderKeyring,
    held: () => readonly SyncContentKey[]
  ) =>
    createDeviceSync({
      fetch: server.fetch,
      authHeaders: () => ({ authorization: 'Bearer session-token' }),
      workspaceId: adeaWorkspaceId,
      controlPlaneWorkspaceId: workspaceId,
      signingKey: () => key,
      keyring: () => keyring,
      contentKeys: async () => held(),
      now,
    })
  // The reader's keys, each placed at the revision its wrap gave (or not placed at all).
  const placed = (place: boolean) =>
    upTo(3).map((key) =>
      place ? { ...key, existedAtRevision: contentKeyRevision(key.ckv)! } : key
    )
  // The genesis device as it was while it managed: it writes under revision 4's keyring.
  let genesisCkv = 1
  const genesis = client(w.genesis, w.r4, () => upTo(genesisCkv))
  return {
    w,
    server,
    client,
    upTo,
    placed,
    genesis,
    setGenesisCkv: (n: number) => (genesisCkv = n),
  }
}

describe('a demoted, unrevoked former manager in the sync log', () => {
  test('its rewraps count under versions from while it managed, not under newer ones', async () => {
    const s = await syncWorld()
    const itemId = newSyncItemId()
    await s.genesis.putObject('files', itemId, canaryBody, { path: canaryPath })
    const live = s.genesis.fold((await s.genesis.pull(0)).entries).get(itemId)!.current!
    s.setGenesisCkv(2)
    await s.genesis.rewrap('files', itemId, live)
    s.setGenesisCkv(3)
    await s.genesis.rewrap('files', itemId, live)

    const reader = s.client(s.w.laptop, s.w.r7, () => s.placed(true))
    const pulled = await reader.pull(0)
    expect(pulled.rejected.map((rejected) => rejected.code)).toEqual(['SYNC_AUTHOR_NOT_PRIMARY'])
    expect(pulled.entries.filter((entry) => entry.kind === 'rewrap')).toHaveLength(1)
    const current = reader.fold(pulled.entries).get(itemId)!.current!
    expect(current.dataKey.ckv).toBe(2)
    expect(await reader.getObject(current)).toEqual(canaryBody)

    // A reader that cannot place versions takes no former manager's rewrap at all.
    const blind = s.client(s.w.laptop, s.w.r7, () => s.upTo(3))
    const unplaced = await blind.pull(0)
    expect(unplaced.rejected).toHaveLength(2)
    expect(blind.fold(unplaced.entries).get(itemId)!.current!.dataKey.ckv).toBe(1)

    // A snapshot keeps the same rewraps the fold does.
    const sealed = new Map(pulled.sealed.map((entry) => [entry.entryId, entry.seq]))
    const all = (await s.genesis.pull(0)).entries.map((entry) => ({
      ...entry,
      seq: sealed.get(entry.entryId) ?? 0,
    }))
    const items = await syncSnapshotItems(all, {
      ...(await reader.syncAuthorities()),
      tombstonesSinceMs: 0,
      reseal: async (_objectId, dataKey) => dataKey,
    })
    const head = items[0]!.heads[0]!
    expect(head.kind === 'put' && head.dataKey.ckv).toBe(2)

    // The current manager's rewrap under the newest version counts.
    const laptop = s.client(s.w.laptop, s.w.r7, () => s.placed(true))
    await laptop.rewrap('files', itemId, current)
    const after = await reader.pull(0)
    expect(reader.fold(after.entries).get(itemId)!.current!.dataKey.ckv).toBe(3)
  })

  test('a checkpoint of its in the tail is stepped past and the full log still folds', async () => {
    const s = await syncWorld()
    const itemId = newSyncItemId()
    s.setGenesisCkv(3)
    await s.genesis.putObject('files', itemId, canaryBody, { path: canaryPath })
    await writeCheckpoint(s.genesis, { primarySigningKeyId: s.w.genesis.keyId, prev: null })
    const reader = s.client(s.w.laptop, s.w.r7, () => s.placed(true))
    const pulled = await reader.pull(0)
    expect(pulled.base).toBeUndefined()
    expect(pulled.rejected.map((rejected) => rejected.code)).toEqual(['SYNC_AUTHOR_NOT_PRIMARY'])
    const current = reader.fold(pulled.entries).get(itemId)!.current!
    expect(await reader.getObject(current)).toEqual(canaryBody)
  })

  test('its checkpoint from while it managed is adopted; one under a newer version is refused', async () => {
    for (const [ckv, expected] of [
      [2, 'accepted'],
      [3, 'SYNC_AUTHOR_NOT_PRIMARY'],
    ] as const) {
      const s = await syncWorld()
      const itemId = newSyncItemId()
      s.setGenesisCkv(ckv)
      await s.genesis.putObject('files', itemId, canaryBody, { path: canaryPath })
      const checkpoint = await writeCheckpoint(s.genesis, {
        primarySigningKeyId: s.w.genesis.keyId,
        prev: null,
      })
      s.server.prune(checkpoint.throughSeq)
      const reader = s.client(s.w.laptop, s.w.r7, () => s.placed(true))
      expect(await code(reader.pull(0))).toBe(expected)
      // A reader that cannot place versions adopts no former manager's checkpoint.
      const blind = s.client(s.w.laptop, s.w.r7, () => s.upTo(3))
      expect(await code(blind.pull(0))).toBe('SYNC_AUTHOR_NOT_PRIMARY')
    }
  })
})
