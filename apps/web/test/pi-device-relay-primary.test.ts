import { describe, expect, test } from 'bun:test'
import type { RuntimeNodeView } from '@adea-ai/db'

import {
  certifyKeyringManagers,
  keyringDigest,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKey,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  forgetVerifiedRelayKeyrings,
  relayApprovers,
  relayOwnMachinesReady,
  relaySealedNamesReady,
  relayKeyringAnchor,
  relayPrimaryDevice,
  verifiedRelayKeyring,
  verifiedStoredRelayKeyring,
} from '../src/server/pi-device-relay-primary'

function node(overrides: Partial<RuntimeNodeView> & { signing?: string | null }): RuntimeNodeView {
  const { signing = 'S'.repeat(43), ...rest } = overrides
  return {
    controlPlaneRuntimeNodeRefId: 'rnr_01JABCDEF0123456789ABCDEFH',
    displayName: 'Mac',
    health: 'healthy',
    id: 'node',
    keys:
      signing === null
        ? []
        : [
            {
              algorithm: 'ed25519',
              fingerprint: 'f',
              keyId: 'k',
              keyVersion: 1,
              publicKey: signing,
              retiredAt: null,
              role: 'signing',
              verifiedAt: null,
            },
          ],
    kind: 'local_device',
    lastProofAt: null,
    lastSeenAt: null,
    pairedAt: '2026-10-30T10:00:00.000Z',
    pairingState: 'paired',
    platform: 'darwin-arm64',
    revocationReason: null,
    revokedAt: null,
    softwareVersion: '0.113.0',
    trustMetadata: {},
    ...rest,
  } as RuntimeNodeView
}

describe('relay primary device', () => {
  test('is the first paired machine that is still paired and holds a current signing key', () => {
    expect(relayPrimaryDevice([])).toBeNull()
    const nodes = [
      node({
        id: 'later',
        controlPlaneRuntimeNodeRefId: 'rnr_01JABCDEF0123456789ABCDEFK',
        pairedAt: '2026-10-30T12:00:00.000Z',
        signing: 'L'.repeat(43),
      }),
      node({ id: 'revoked', pairingState: 'revoked', pairedAt: '2026-10-29T01:00:00.000Z' }),
      node({ id: 'keyless', signing: null, pairedAt: '2026-10-29T02:00:00.000Z' }),
      node({ id: 'first', pairedAt: '2026-10-29T03:00:00.000Z', signing: 'F'.repeat(43) }),
    ]
    expect(relayPrimaryDevice(nodes)).toEqual({
      primaryDeviceId: 'rnr_01JABCDEF0123456789ABCDEFH',
      primarySigningPublicKey: 'F'.repeat(43),
    })
  })
})

const seed = (byte: number) => Buffer.alloc(32, byte).toString('base64url')
const entry = (key: RelaySigningKeyPair, deviceId: string): AuthorizedSenderKey => ({
  senderKeyId: key.keyId,
  kind: 'device',
  principalId: 'user:user-1',
  deviceId,
  signingPublicKey: key.publicKey,
  approvedAt: '2026-10-30T10:00:00.000Z',
})
const manager = (key: RelaySigningKeyPair, deviceId: string) => ({
  deviceId,
  signingKeyId: key.keyId,
  signingPublicKey: key.publicKey,
})

/** Each poll reads the keyring afresh, so each call gets its own copy of the same bytes. */
const read = (keyring: unknown) => JSON.parse(JSON.stringify(keyring)) as unknown

describe('relay keyring anchor and approvers', () => {
  const GENESIS = 'rnr_01JABCDEF0123456789ABCDEFH'
  const LAPTOP = 'rnr_01JABCDEF0123456789ABCDEFK'
  const WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'

  async function world() {
    const genesis = await relaySigningKeyPairFromSeed('device', seed(1))
    const laptop = await relaySigningKeyPairFromSeed('device', seed(2))
    const v1 = await signAuthorizedSenderKeyring(
      {
        keyringVersion: 1,
        workspaceId: WORKSPACE,
        revision: 3,
        issuedAt: '2026-10-30T10:00:00.000Z',
        primaryDeviceId: GENESIS,
        primarySigningKeyId: genesis.keyId,
        entries: [entry(genesis, GENESIS), entry(laptop, LAPTOP)],
      },
      genesis
    )
    const both = await certifyKeyringManagers({
      keyring: v1,
      revision: 4,
      managers: [manager(genesis, GENESIS), manager(laptop, LAPTOP)],
      signer: genesis,
    })
    const r4 = await signAuthorizedSenderKeyring(
      {
        keyringVersion: 2,
        workspaceId: WORKSPACE,
        revision: 4,
        issuedAt: '2026-10-30T10:00:00.000Z',
        genesisDeviceId: GENESIS,
        genesisSigningKeyId: genesis.keyId,
        signerKeyId: genesis.keyId,
        previousKeyringDigest: await keyringDigest(v1),
        managerChain: [both],
        entries: [entry(genesis, GENESIS), entry(laptop, LAPTOP)],
      },
      genesis
    )
    // The laptop takes the genesis machine off the managers and revokes it.
    const laptopOnly = await certifyKeyringManagers({
      keyring: r4,
      revision: 5,
      managers: [manager(laptop, LAPTOP)],
      signer: laptop,
    })
    const r5 = await signAuthorizedSenderKeyring(
      {
        keyringVersion: 2,
        workspaceId: WORKSPACE,
        revision: 5,
        issuedAt: '2026-10-30T11:00:00.000Z',
        genesisDeviceId: GENESIS,
        genesisSigningKeyId: genesis.keyId,
        signerKeyId: laptop.keyId,
        previousKeyringDigest: await keyringDigest(r4),
        managerChain: [both, laptopOnly],
        entries: [
          { ...entry(genesis, GENESIS), revokedAt: '2026-10-30T11:00:00.000Z' },
          entry(laptop, LAPTOP),
        ],
      },
      laptop
    )
    const nodes = [
      node({ id: 'genesis', controlPlaneRuntimeNodeRefId: GENESIS, signing: genesis.publicKey }),
      node({
        id: 'laptop',
        displayName: 'MacBook Pro',
        controlPlaneRuntimeNodeRefId: LAPTOP,
        pairedAt: '2026-10-30T11:00:00.000Z',
        signing: laptop.publicKey,
      }),
    ]
    return { genesis, laptop, v1, r4, r5, nodes }
  }

  test('the anchor is the genesis machine, and stays it after that machine stops managing', async () => {
    const { genesis, r5, nodes } = await world()
    const pinned = { primaryDeviceId: GENESIS, primarySigningPublicKey: genesis.publicKey }
    expect(relayKeyringAnchor(nodes, null)).toEqual(pinned)
    expect(relayKeyringAnchor(nodes, r5)).toEqual(pinned)
    // Even once the genesis machine is unpaired, every machine's pin stays where it was.
    const unpaired = nodes.map((candidate) =>
      candidate.id === 'genesis' ? { ...candidate, pairingState: 'revoked' as const } : candidate
    )
    expect(relayKeyringAnchor(unpaired, r5)).toEqual(pinned)
    // With the genesis gone and before any keyring, the next paired machine starts one.
    expect(relayKeyringAnchor(unpaired, null)?.primaryDeviceId).toBe(LAPTOP)
  })

  test('a stored keyring cannot name an anchor no machine proved at pairing', async () => {
    const { r5, nodes } = await world()
    const stranger = await relaySigningKeyPairFromSeed('device', seed(9))
    const forged = await signAuthorizedSenderKeyring(
      {
        keyringVersion: 1,
        workspaceId: WORKSPACE,
        revision: 9,
        issuedAt: '2026-10-30T12:00:00.000Z',
        primaryDeviceId: GENESIS,
        primarySigningKeyId: stranger.keyId,
        entries: [
          {
            senderKeyId: stranger.keyId,
            kind: 'device',
            principalId: 'user:user-1',
            deviceId: GENESIS,
            signingPublicKey: stranger.publicKey,
            approvedAt: '2026-10-30T12:00:00.000Z',
          },
        ],
      },
      stranger
    )
    const anchor = relayKeyringAnchor(nodes, forged)
    expect(anchor?.primarySigningPublicKey).not.toBe(stranger.publicKey)
    expect(await verifiedRelayKeyring(forged, anchor, WORKSPACE)).toBeNull()
    // The genuine keyring verifies; an older one never replaces a newer trusted one.
    const trusted = await verifiedRelayKeyring(r5, anchor, WORKSPACE)
    expect(trusted?.revision).toBe(5)
  })

  test('approvers are the paired managers by name; before a keyring, the anchor machine', async () => {
    const { genesis, r4, r5, nodes } = await world()
    const anchor = relayKeyringAnchor(nodes, r4)
    expect(relayApprovers(nodes, null, anchor)).toEqual([{ deviceId: GENESIS, name: 'Mac' }])
    const verified4 = await verifiedRelayKeyring(r4, anchor, WORKSPACE)
    expect(relayApprovers(nodes, verified4, anchor)).toEqual([
      { deviceId: GENESIS, name: 'Mac' },
      { deviceId: LAPTOP, name: 'MacBook Pro' },
    ])
    const verified5 = await verifiedRelayKeyring(r5, anchor, WORKSPACE)
    expect(relayApprovers(nodes, verified5, anchor)).toEqual([
      { deviceId: LAPTOP, name: 'MacBook Pro' },
    ])
    // A manager that is no longer paired is never offered.
    const unpaired = nodes.map((candidate) =>
      candidate.id === 'laptop' ? { ...candidate, pairingState: 'revoked' as const } : candidate
    )
    expect(relayApprovers(unpaired, verified5, anchor)).toEqual([])
    expect(relayApprovers([], null, null)).toEqual([])
    expect(genesis.keyId).toStartWith('dpk_')
    // With the relay's presence list, each approver says whether it can answer now (adea#322).
    expect(
      relayApprovers(nodes, verified4, anchor, [
        { deviceId: GENESIS, online: false, lastSeenAt: '2026-12-03T23:00:00.000Z' },
        { deviceId: LAPTOP, online: true, lastSeenAt: '2026-12-04T06:00:00.000Z' },
      ])
    ).toEqual([
      { deviceId: GENESIS, name: 'Mac', online: false, lastSeenAt: '2026-12-03T23:00:00.000Z' },
      {
        deviceId: LAPTOP,
        name: 'MacBook Pro',
        online: true,
        lastSeenAt: '2026-12-04T06:00:00.000Z',
      },
    ])
    // A manager the relay never saw is offline, with no time.
    expect(relayApprovers(nodes, verified4, anchor, [])).toEqual([
      { deviceId: GENESIS, name: 'Mac', online: false },
      { deviceId: LAPTOP, name: 'MacBook Pro', online: false },
    ])
  })

  test("a member's own computer is offered only when every live machine reads its limit (adea#503)", async () => {
    const { r4, r5, nodes } = await world()
    const anchor = relayKeyringAnchor(nodes, r4)
    const both = await verifiedRelayKeyring(r4, anchor, WORKSPACE)
    const running = (versions: Record<string, string>) =>
      nodes.map((candidate) => ({
        ...candidate,
        softwareVersion:
          versions[candidate.controlPlaneRuntimeNodeRefId ?? ''] ?? candidate.softwareVersion,
      }))
    const current = running({ [GENESIS]: '0.172.0', [LAPTOP]: '0.180.1' })
    expect(relayOwnMachinesReady(current, both)).toBe(true)
    const old = running({ [GENESIS]: '0.171.4', [LAPTOP]: '0.172.0' })
    expect(relayOwnMachinesReady(old, both)).toBe(false)
    expect(relayOwnMachinesReady(running({ [GENESIS]: 'dev', [LAPTOP]: '0.172.0' }), both)).toBe(
      false
    )
    // A machine Adea does not list counts as too old, and without a keyring nothing is known.
    expect(relayOwnMachinesReady([], both)).toBe(false)
    expect(relayOwnMachinesReady(current, null)).toBe(false)
    // A revoked machine holds nobody back.
    expect(relayOwnMachinesReady(old, await verifiedRelayKeyring(r5, anchor, WORKSPACE))).toBe(true)
  })

  test('names are sealed only once every live machine opens them', async () => {
    const { r4, nodes } = await world()
    const both = await verifiedRelayKeyring(r4, relayKeyringAnchor(nodes, r4), WORKSPACE)
    const running = (genesis: string, laptop: string) =>
      nodes.map((candidate) => ({
        ...candidate,
        softwareVersion:
          { [GENESIS]: genesis, [LAPTOP]: laptop }[candidate.controlPlaneRuntimeNodeRefId ?? ''] ??
          candidate.softwareVersion,
      }))
    expect(relaySealedNamesReady(running('0.173.0', '0.174.2'), both)).toBe(true)
    expect(relaySealedNamesReady(running('0.172.9', '0.174.2'), both)).toBe(false)
    expect(relaySealedNamesReady(running('0.173.0', '0.174.2'), null)).toBe(false)
  })

  test('a stored keyring is verified once per revision, anchor and workspace', async () => {
    forgetVerifiedRelayKeyrings()
    const { genesis, laptop, r4, r5, nodes } = await world()
    const anchor = relayKeyringAnchor(nodes, r5)
    const first = await verifiedStoredRelayKeyring(read(r5), anchor, WORKSPACE)
    expect(first?.revision).toBe(5)
    const again = await verifiedStoredRelayKeyring(read(r5), anchor, WORKSPACE)
    expect(again).toBe(first)
    // The kept answer is frozen, so no caller can change what the next poll gets.
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first?.entries[0])).toBe(true)
    // A new revision is new bytes, so it is verified on its own.
    expect((await verifiedStoredRelayKeyring(read(r4), anchor, WORKSPACE))?.revision).toBe(4)
    // The same bytes in another workspace, or pinned to another key, are never served from it.
    expect(
      await verifiedStoredRelayKeyring(read(r5), anchor, 'wsp_01JABCDEF0123456789ABCDEFZ')
    ).toBeNull()
    expect(
      await verifiedStoredRelayKeyring(
        read(r5),
        {
          primaryDeviceId: GENESIS,
          primarySigningPublicKey: laptop.publicKey,
        },
        WORKSPACE
      )
    ).toBeNull()
    // A copy with one changed byte is a different keyring and does not verify.
    const tampered = read(r5) as { entries: { approvedAt: string }[] }
    tampered.entries[1]!.approvedAt = '2026-10-30T10:00:01.000Z'
    expect(await verifiedStoredRelayKeyring(tampered, anchor, WORKSPACE)).toBeNull()
    expect(await verifiedStoredRelayKeyring(read(r5), anchor, WORKSPACE)).toBe(first)
    // Without an anchor or a keyring there is nothing to verify.
    expect(await verifiedStoredRelayKeyring(read(r5), null, WORKSPACE)).toBeNull()
    expect(await verifiedStoredRelayKeyring(null, anchor, WORKSPACE)).toBeNull()
    expect(genesis.keyId).toStartWith('dpk_')
  })

  test('the isolate keeps only the newest few keyring answers', async () => {
    forgetVerifiedRelayKeyrings()
    const { r5, nodes } = await world()
    const anchor = relayKeyringAnchor(nodes, r5)
    const first = await verifiedStoredRelayKeyring(structuredClone(r5), anchor, WORKSPACE)
    for (let index = 0; index < 40; index++) {
      const other = `wsp_01JABCDEF0123456789ABC${String(index).padStart(4, '0')}`
      expect(await verifiedStoredRelayKeyring(structuredClone(r5), anchor, other)).toBeNull()
    }
    const later = await verifiedStoredRelayKeyring(structuredClone(r5), anchor, WORKSPACE)
    expect(later).not.toBe(first)
    expect(later).toEqual(first)
  })

  test('the anchor reads a stored keyring the same way when its parse is kept', async () => {
    forgetVerifiedRelayKeyrings()
    const { genesis, r5, nodes } = await world()
    const pinned = { primaryDeviceId: GENESIS, primarySigningPublicKey: genesis.publicKey }
    const copy = structuredClone(r5)
    expect(relayKeyringAnchor(nodes, copy)).toEqual(pinned)
    expect(relayKeyringAnchor(nodes, structuredClone(r5))).toEqual(pinned)
    // Kept parses never stand in for a keyring that does not parse.
    expect(relayKeyringAnchor(nodes, { ...structuredClone(r5), keyringVersion: 7 })).toEqual(pinned)
    expect(relayKeyringAnchor([], structuredClone(r5))).toBeNull()
    // The caller's own object is left as it was.
    expect(Object.isFrozen(copy)).toBe(false)
  })
})
