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
  relayApprovers,
  relayKeyringAnchor,
  relayPrimaryDevice,
  verifiedRelayKeyring,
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
})
