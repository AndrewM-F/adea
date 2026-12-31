// Operation bounds for the Pi device's state, list and session bookkeeping: an unchanged file is
// parsed once, keyring and machine lists are indexed rather than scanned per entry, incremental
// sync observes only pending writes, and a rebuilt keyring is read only when it changes.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  generateRelayEncryptionKeyPair,
  relaySigningKeyPairFromSeed,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  controlGrantsPath,
  ControlGrantStoreError,
  createControlGrantStore,
} from '../shell/src/pi-device/control-grants'
import { nameControlGrants, OWN_SESSION_LABEL } from '../shell/src/pi-device/control-grant-names'
import { createOctyMachines } from '../shell/src/pi-device/octy-machines'
import { checkpointReadersCurrent } from '../shell/src/pi-device/sync/checkpoint'
import { syncKeyring } from '../shell/src/pi-device/sync/keyring'
import {
  createPiSyncLibrarySource,
  type PiSyncLibraryClient,
} from '../shell/src/pi-device/sync/library-state'
import { createPiSyncPublisher } from '../shell/src/pi-device/sync/publish'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})

function scratch(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const WS = 'wsp_01JABCDEF0123456789ABCDEFG'
const SELF = `dpk_${'a'.repeat(32)}`

describe('control grants cache', () => {
  const grant = (index: number) => ({
    id: `grant-${index}`,
    peerId: `key:spk_${index}`,
    peerLabel: 'Machine 7K2Q-AB12',
    workspaceId: 'ws',
    access: 'full',
    direction: 'it-controls-this',
    via: 'account',
    grantedAt: '2026-12-02T10:00:00.000Z',
  })

  test('repeated lookups parse an unchanged file once, and an external write is read at once', () => {
    const dir = scratch('grants-cache-')
    const path = controlGrantsPath(dir)
    const grants = Array.from({ length: 400 }, (_, index) => grant(index))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ version: 1, grants, migrated: ['account:ws'] }))
    const store = createControlGrantStore({ path })
    expect(store.find('key:spk_0', 'ws')?.id).toBe('grant-0')
    const readSpy = spyOn(fs, 'readFileSync')
    const parseSpy = spyOn(JSON, 'parse')
    try {
      for (let index = 0; index < 100; index += 1) {
        expect(store.find(`key:missing-${index}`, 'ws')).toBeUndefined()
        expect(store.migrated('account:ws')).toBe(true)
      }
      expect(readSpy.mock.calls.length).toBe(0)
      expect(parseSpy.mock.calls.length).toBe(0)

      // Another process revokes the grant; the next lookup must see the new file.
      const revoked = grants.map((entry, index) =>
        index === 0 ? { ...entry, revokedAt: '2026-12-03T00:00:00.000Z' } : entry
      )
      writeFileSync(path, JSON.stringify({ version: 1, grants: revoked, migrated: ['account:ws'] }))
      expect(store.find('key:spk_0', 'ws')?.revokedAt).toBe('2026-12-03T00:00:00.000Z')
      expect(readSpy.mock.calls.length).toBeGreaterThan(0)
    } finally {
      readSpy.mockRestore()
      parseSpy.mockRestore()
    }
  })

  test('a write invalidates the cache, then the validated persisted bytes stay warm', () => {
    const dir = scratch('grants-write-')
    const path = controlGrantsPath(dir)
    const store = createControlGrantStore({ path })
    const granted = store.grant({
      peerId: 'key:spk_new',
      peerLabel: 'Laptop',
      workspaceId: 'ws',
      access: 'full',
      direction: 'it-controls-this',
      via: 'direct',
    })
    const readSpy = spyOn(fs, 'readFileSync')
    const parseSpy = spyOn(JSON, 'parse')
    try {
      // The first lookup after a write validates the file on disk once.
      expect(store.find('key:spk_new', 'ws')?.id).toBe(granted.id)
      expect(readSpy.mock.calls.length).toBe(1)
      expect(parseSpy.mock.calls.length).toBe(1)
      for (let index = 0; index < 50; index += 1) {
        expect(store.find('key:spk_new', 'ws')?.id).toBe(granted.id)
        expect(store.list()).toHaveLength(1)
      }
      expect(readSpy.mock.calls.length).toBe(1)
      expect(parseSpy.mock.calls.length).toBe(1)
    } finally {
      readSpy.mockRestore()
      parseSpy.mockRestore()
    }
    // Returned and parsed grants are immutable, so a holder cannot change the store's answer.
    expect(Object.isFrozen(granted)).toBe(true)
    expect(Object.isFrozen(store.find('key:spk_new', 'ws'))).toBe(true)
    expect(store.find('key:spk_new', 'ws')?.revokedAt).toBeUndefined()

    writeFileSync(path, 'not json')
    expect(() => store.list()).toThrow(ControlGrantStoreError)
    const readsAfterFailure = spyOn(fs, 'readFileSync')
    const parsesAfterFailure = spyOn(JSON, 'parse')
    try {
      expect(() => store.list()).toThrow(ControlGrantStoreError)
      expect(readsAfterFailure.mock.calls.length).toBe(0)
      expect(parsesAfterFailure.mock.calls.length).toBe(0)
    } finally {
      readsAfterFailure.mockRestore()
      parsesAfterFailure.mockRestore()
    }
  })

  test('a write past the 4,096-record limit is rejected on the next lookup, not served from cache', () => {
    const dir = scratch('grants-limit-')
    const path = controlGrantsPath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const historical = Array.from({ length: 4_096 }, (_, index) => ({
      id: `historical-${index}`,
      peerId: `key:spk_history_${index}`,
      peerLabel: 'Machine 7K2Q-AB12',
      workspaceId: 'ws',
      access: 'full',
      direction: 'it-controls-this',
      via: 'direct',
      grantedAt: '2026-12-01T00:00:00.000Z',
      revokedAt: '2026-12-01T00:00:00.000Z',
    }))
    writeFileSync(path, JSON.stringify({ version: 1, grants: historical, migrated: [] }))
    const store = createControlGrantStore({ path })
    expect(store.list()).toHaveLength(4_096)

    const appended = store.grant({
      peerId: 'key:spk_new',
      peerLabel: 'Laptop',
      workspaceId: 'ws',
      access: 'full',
      direction: 'it-controls-this',
      via: 'direct',
    })
    expect(appended.peerId).toBe('key:spk_new')

    // The persisted 4,097-record file is rejected by every reader, warm store included.
    const fresh = createControlGrantStore({ path })
    expect(() => fresh.list()).toThrow(ControlGrantStoreError)
    expect(() => store.find('key:spk_new', 'ws')).toThrow(ControlGrantStoreError)
    expect(() => store.list()).toThrow(ControlGrantStoreError)
  })
})

describe('bookkeeping lookups', () => {
  test('naming many grants indexes the keyring once and keeps the first duplicate entry', async () => {
    let reads = 0
    const entries = Array.from({ length: 200 }, (_, index) => ({
      get senderKeyId() {
        reads += 1
        return `spk_${index}`
      },
      kind: 'session' as const,
      principalId: 'user:1',
    }))
    const grants = Array.from({ length: 200 }, (_, index) => ({
      id: `grant-${index}`,
      peerId: `key:spk_${index}`,
      peerLabel: `Session 9XYZ-${String(index).padStart(4, '0')}`,
      peerKind: undefined as string | undefined,
      workspaceId: 'ws',
      access: 'full' as const,
      direction: 'it-controls-this' as const,
      via: 'account' as const,
      grantedAt: '2026-12-02T10:00:00.000Z',
    }))
    const byId = new Map(grants.map((entry) => [entry.id, entry]))
    const store = {
      list: () => grants,
      describe: (id: string, peer: { peerLabel: string; peerKind?: string }) => {
        const entry = byId.get(id)!
        entry.peerLabel = peer.peerLabel
        entry.peerKind = peer.peerKind
      },
    } as unknown as Parameters<typeof nameControlGrants>[0]['store']
    expect(
      await nameControlGrants({
        store,
        workspaceId: 'ws',
        keyring: { entries } as unknown as AuthorizedSenderKeyring,
        principalId: 'user:1',
        deviceName: async () => undefined,
      })
    ).toBe(200)
    expect(reads).toBeLessThanOrEqual(entries.length)
    expect(grants.every((entry) => entry.peerLabel === OWN_SESSION_LABEL)).toBe(true)

    // The keyring's earlier entry wins, as a linear `find` did.
    const duplicates = {
      entries: [
        { senderKeyId: 'dup', kind: 'session', principalId: 'user:1' },
        { senderKeyId: 'dup', kind: 'session', principalId: 'user:2' },
      ],
    } as unknown as AuthorizedSenderKeyring
    const one = [
      {
        ...grants[0]!,
        id: 'one',
        peerId: 'key:dup',
        peerLabel: 'Session 9XYZ-9999',
        peerKind: undefined,
      },
    ]
    await nameControlGrants({
      store: {
        list: () => one,
        describe: (_id: string, peer: { peerLabel: string; peerKind?: string }) => {
          one[0]!.peerLabel = peer.peerLabel
          one[0]!.peerKind = peer.peerKind
        },
      } as unknown as Parameters<typeof nameControlGrants>[0]['store'],
      workspaceId: 'ws',
      keyring: duplicates,
      principalId: 'user:1',
      deviceName: async () => undefined,
    })
    expect(one[0]!.peerLabel).toBe(OWN_SESSION_LABEL)
  })

  test('the checkpoint rollout gate reads each machine node once, keeping duplicate-id semantics', () => {
    let reads = 0
    const nodes = Array.from({ length: 200 }, (_, index) => ({
      get controlPlaneRuntimeNodeRefId() {
        reads += 1
        return `rnr_${index}`
      },
      get softwareVersion() {
        reads += 1
        return '0.140.0'
      },
    }))
    const keyring = {
      entries: Array.from({ length: 200 }, (_, index) => ({
        senderKeyId: `dpk_${index}`,
        kind: 'device' as const,
        deviceId: `rnr_${index}`,
      })),
    } as Parameters<typeof checkpointReadersCurrent>[0]
    expect(checkpointReadersCurrent(keyring, nodes, '0.140.0')).toBe(true)
    expect(reads).toBeLessThanOrEqual(nodes.length * 2)

    const gate = (deviceIds: string[]) =>
      checkpointReadersCurrent(
        {
          entries: deviceIds.map((deviceId, index) => ({
            senderKeyId: `dpk_${index}`,
            kind: 'device' as const,
            deviceId,
          })),
        },
        [
          { controlPlaneRuntimeNodeRefId: 'dup', softwareVersion: '0.139.0' },
          { controlPlaneRuntimeNodeRefId: 'dup', softwareVersion: '0.140.0' },
        ],
        '0.140.0'
      )
    expect(gate(['dup'])).toBe(true)
    expect(gate(['missing'])).toBe(false)
  })

  test('Octy machine lookup indexes Adea nodes once instead of scanning them per keyring device', async () => {
    let nodeReads = 0
    const nodes = Array.from({ length: 120 }, (_, index) => ({
      get controlPlaneRuntimeNodeRefId() {
        nodeReads += 1
        return `dev_${index}`
      },
      id: `node_${index}`,
      pairingState: 'paired',
      displayName: `Machine ${index}`,
    }))
    const keyring = {
      entries: Array.from({ length: 120 }, (_, index) => ({
        senderKeyId: `dpk_${index}`,
        kind: 'device',
        deviceId: `dev_${index}`,
        principalId: 'user:1',
        signingPublicKey: 'x',
        encryptionKeyId: 'hpk_x',
        encryptionPublicKey: 'x',
        approvedAt: '2026-12-01T00:00:00.000Z',
      })),
    } as unknown as AuthorizedSenderKeyring
    const machines = createOctyMachines({
      workspaceId: WS,
      relayWorkspaceId: 'wsp_relay',
      deviceId: 'host',
      relaySecrets: { signingSeed: 'x' },
      octyKeys: {
        signer: async () => {
          throw new Error('no key should be read for a lookup')
        },
      },
      octyHost: async () => ({ deviceId: 'host' }),
      keyring: async () => keyring,
      nodes: async () => nodes,
      post: async () => Response.json({}, { status: 500 }),
      octyHere: () => 'off',
      octyOffHere: () => false,
      resultSeal: async () => undefined,
    })
    expect(
      await machines.check({ machineId: 'dev_missing', operation: 'dev.session.list' })
    ).toEqual({ status: 404, body: { code: 'OCTY_MACHINE_UNKNOWN' } })
    expect(nodeReads).toBe(nodes.length)
  })

  test('Octy list reads its identity and own keyring entry once for every machine', async () => {
    const seed = Buffer.alloc(32, 7).toString('base64url')
    const own = await relaySigningKeyPairFromSeed('device', seed)
    const encryption = await generateRelayEncryptionKeyPair()
    let keyringReads = 0
    let signerCalls = 0
    const entry = (deviceId: string, keyId: () => string) => ({
      get senderKeyId() {
        keyringReads += 1
        return keyId()
      },
      kind: 'device' as const,
      deviceId,
      principalId: 'user:1',
      signingPublicKey: own.publicKey,
      encryptionKeyId: encryption.keyId,
      encryptionPublicKey: encryption.publicKey,
      approvedAt: '2026-12-01T00:00:00.000Z',
    })
    const entries = Array.from({ length: 9 }, (_, index) =>
      entry(`dev_${index}`, () => `dpk_${index}`)
    )
    // This machine's own entry is last, so every per-send scan would read all entries.
    entries.push(entry('host', () => own.keyId))
    const keyring = { entries } as unknown as AuthorizedSenderKeyring
    const machines = createOctyMachines({
      workspaceId: WS,
      relayWorkspaceId: 'wsp_relay',
      deviceId: 'host',
      relaySecrets: { signingSeed: seed },
      octyKeys: {
        signer: async () => {
          signerCalls += 1
          return own
        },
      },
      octyHost: async () => ({ deviceId: 'host' }),
      keyring: async () => keyring,
      nodes: async () =>
        [...Array.from({ length: 9 }, (_, index) => `dev_${index}`), 'host'].map(
          (deviceId, index) => ({
            controlPlaneRuntimeNodeRefId: deviceId,
            id: `node_${index}`,
            pairingState: 'paired',
            displayName: deviceId,
          })
        ),
      post: async () => Response.json({ code: 'RELAY_DEVICE_OFFLINE' }, { status: 409 }),
      octyHere: () => 'off',
      octyOffHere: () => false,
      resultSeal: async () => undefined,
    })
    const listed = await machines.list()
    expect(listed.status).toBe(200)
    expect((listed.body as { machines: unknown[] }).machines).toHaveLength(10)
    expect(signerCalls).toBe(1)
    expect(keyringReads).toBeLessThanOrEqual(entries.length)
  })
})

describe('incremental sync bookkeeping', () => {
  test('observing an incremental pull looks up pending items instead of scanning all state', async () => {
    const dir = scratch('publish-observe-')
    const statePath = join(dir, 'published.json')
    const sessions: Record<string, unknown> = {
      pending: { through: 0, parts: 0, pending: { itemId: 'sit_session_pending', through: 5 } },
    }
    for (let index = 0; index < 300; index += 1)
      sessions[`closed-${index}`] = { through: 10, parts: 1, closed: true }
    const artifacts: Record<string, unknown> = {
      'sha256:pending': { itemId: 'sit_artifact_pending' },
    }
    for (let index = 0; index < 600; index += 1)
      artifacts[`sha256:${index}`] = { itemId: `sit_done_${index}`, done: true }
    writeFileSync(statePath, JSON.stringify({ version: 1, sessions, artifacts, files: {} }))
    const publisher = createPiSyncPublisher({ statePath, log: () => undefined })
    await publisher.observe([])

    const originalValues = Object.values
    let scanned = 0
    Object.values = ((value: object) => {
      const entries = originalValues(value)
      scanned += entries.length
      return entries
    }) as typeof Object.values
    try {
      for (let index = 0; index < 100; index += 1)
        await publisher.observe([
          { namespace: 'artifacts', kind: 'put', itemId: `sit_unknown_${index}` },
        ])
      expect(scanned).toBe(0)
      await publisher.observe([
        { namespace: 'artifacts', kind: 'put', itemId: 'sit_artifact_pending' },
        { namespace: 'sessions', kind: 'put', itemId: 'sit_session_pending' },
      ])
      expect(scanned).toBe(0)
    } finally {
      Object.values = originalValues
    }
    const after = JSON.parse(readFileSync(statePath, 'utf8')) as {
      sessions: Record<string, { through: number; parts: number; pending?: unknown }>
      artifacts: Record<string, { done?: boolean }>
    }
    expect(after.artifacts['sha256:pending']).toEqual({
      itemId: 'sit_artifact_pending',
      done: true,
    })
    expect(after.sessions.pending).toEqual({ through: 5, parts: 1 })
  })

  test('an unchanged keyring is not re-indexed on each incremental library pull', async () => {
    const dir = scratch('library-pulls-')
    const statePath = join(dir, 'library.json')
    let reads = 0
    const entries = Array.from({ length: 100 }, (_, index) => ({
      get senderKeyId() {
        reads += 1
        return index === 0 ? SELF : `dpk_${index}`
      },
      get revokedAt() {
        reads += 1
        return undefined
      },
      kind: 'device' as const,
      deviceId: `dev_${index}`,
      principalId: 'user:1',
      signingPublicKey: 'x',
      approvedAt: '2026-12-01T00:00:00.000Z',
    }))
    const keyring = {
      keyringVersion: 1 as const,
      workspaceId: WS,
      revision: 1,
      primarySigningKeyId: SELF,
      entries,
    } as unknown as AuthorizedSenderKeyring
    let made = 0
    const source = createPiSyncLibrarySource({
      statePath,
      binding: { controlPlaneWorkspaceId: WS, selfKeyId: SELF },
      keyring: async () => keyring,
      client: (readKeyring) =>
        ({
          async pull(afterSeq: number) {
            await readKeyring()
            made += 1
            const entry = {
              entryVersion: 1,
              entryId: `sen_${String(made).padStart(32, '0')}`,
              kind: 'put',
              namespace: 'files',
              itemId: `sit_${String(made).padStart(32, '0')}`,
              hlc: { wallMs: 1_800_000_000_000 + made * 1000, counter: 0, node: SELF },
              path: `note-${made}.md`,
              objectId: `sob_${String(made).padStart(32, '0')}`,
              dataKey: { ckv: 1, nonce: 'n', ciphertext: 'c' },
              plaintextSha256: `sha256:${String(made).padStart(64, '0')}`,
              size: made,
              parents: [],
              authorKeyId: SELF,
            }
            return {
              entries: [entry],
              rejected: [],
              cursor: afterSeq + 1,
              waitingForKey: false,
              sealed: [{ seq: afterSeq + 1, entryId: entry.entryId, ckv: 1 }],
            }
          },
          fold: (opened: unknown) => opened,
          getObject: async () => new Uint8Array(),
          holdsContentKey: async () => true,
        }) as unknown as PiSyncLibraryClient,
      log: () => undefined,
      saveDelayMs: 600_000,
    })
    await source.pull(0)
    expect(reads).toBeGreaterThan(0)
    reads = 0
    let cursor = 1
    for (let index = 0; index < 20; index += 1) {
      await source.pull(cursor)
      cursor += 1
    }
    expect(reads).toBe(0)
  })

  test('a same-revision signed keyring keeps its object, and a new revision is returned', async () => {
    const keyring = (revision: number, signature: string) =>
      ({
        keyringVersion: 1,
        workspaceId: WS,
        revision,
        issuedAt: '2026-12-01T00:00:00.000Z',
        primaryDeviceId: 'dev-0',
        primarySigningKeyId: SELF,
        entries: [],
        signature,
      }) as unknown as AuthorizedSenderKeyring
    const seenFloors: Array<number | undefined> = []
    let next = keyring(1, 'sig-1')
    const sync = syncKeyring(
      {
        workspaceId: WS,
        pairing: {} as never,
        identity: {} as never,
        statePath: '/tmp/unused',
      } as never,
      async (input) => {
        seenFloors.push(input.minimumRevision)
        return next
      }
    )
    const first = await sync()
    next = keyring(1, 'sig-1')
    expect(await sync()).toBe(first)
    next = keyring(2, 'sig-2')
    expect(await sync()).not.toBe(first)
    expect(seenFloors).toEqual([undefined, 1, 1])
  })
})
