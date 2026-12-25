// The loopback session's keyring and the primary device's published keyring are signed by the same
// primary key for the same workspace and reach the same host. They must never share a revision, and
// the host's Control Plane must be able to tell them apart from the signed body alone.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  encodeBase64Url,
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyId,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  verifyAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { openLocalHostSession, signLocalKeyring } from '../shell/src/local-agent/host-session'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import {
  assertCloudKeyringBody,
  CLOUD_KEYRING_FIRST_REVISION,
  keyringOrigin,
  LEGACY_LOCAL_KEYRING_ISSUED_AT,
  LEGACY_LOCAL_KEYRING_REVISION,
  LOCAL_KEYRING_ISSUED_AT,
  LOCAL_KEYRING_REVISION,
} from '../shell/src/pi-device/keyring-origin'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import {
  answerRelaySessionApprovals,
  publishManagedRelayKeyring,
  revokeRelaySessionKey,
  workspaceSealsNames,
} from '../shell/src/pi-device/relay-keyring'
import { piRelayEncryptionKeySigningInput } from '../../../packages/types/src/pi-device-relay'

const WORKSPACE = '3f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const NODE_REF = 'rnr_01JABCDEF0123456789ABCDEFH'
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
// A signed-in primary device: its Pi host serves the Adea workspace, and the loopback session signs
// for that same workspace with the same primary key.
const pairing: PiDevicePairing = {
  runtimeNodeId: 'node-1',
  runtimeNodeRefId: NODE_REF,
  assertionIssuer: `https://runtime-nodes.adea.invalid/${NODE_REF}`,
  keyId: '33333333-3333-4333-8333-333333333333',
  controlPlaneWorkspaceId: CP_WORKSPACE,
  relay: {
    principalId: 'user:user-1',
    primaryDeviceId: NODE_REF,
    primarySigningPublicKey: identity.signingPublicKey,
  },
}
const target = { hostOrigin: 'http://127.0.0.1:3210', pairing, identity }

async function pinned() {
  return {
    primaryDeviceId: NODE_REF,
    keyId: await relaySigningKeyId('device', identity.signingPublicKey),
    publicKey: identity.signingPublicKey,
  }
}

/** A browser session asking to be approved, with an encryption key it vouches for. */
async function browserApproval() {
  const signing = await generateRelaySigningKeyPair('session')
  const encryption = await generateRelayEncryptionKeyPair()
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      'Ed25519',
      signing.privateKey,
      piRelayEncryptionKeySigningInput(signing.publicKey, encryption.publicKey)
    )
  )
  return {
    signing,
    approval: {
      requestId: 'a'.repeat(32),
      principalId: 'user:user-1',
      label: 'Laptop browser',
      signingPublicKey: signing.publicKey,
      encryptionPublicKey: encryption.publicKey,
      encryptionKeySignature: encodeBase64Url(signature),
      requestedAt: '2026-10-30T21:59:00.000Z',
      expiresAt: '2026-10-30T22:09:00.000Z',
    },
  }
}

/** Adea as the primary device sees it, recording every keyring it is handed. */
function cloud(approvals: unknown[] = []) {
  const published: AuthorizedSenderKeyring[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (init.method === 'PUT' && url.endsWith('/relay/keyring'))
      published.push(JSON.parse(String(init.body)))
    if (init.method === 'GET' && url.endsWith('/members'))
      return Response.json({
        members: [{ displayName: 'Andrew', role: 'owner', userId: 'user-1' }],
      })
    if (init.method === 'GET') return Response.json({ approvals })
    return Response.json({}, { status: 200 })
  }) as unknown as typeof fetch
  return { published, fetchImpl }
}

function keyringInput(statePath: string, fetchImpl: typeof fetch, at: string) {
  return {
    cloudOrigin: 'https://octy.ink',
    shellOrigin: 'http://127.0.0.1:4789',
    session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
    workspaceId: WORKSPACE,
    pairing,
    identity,
    statePath,
    now: () => new Date(at),
    fetchImpl,
  }
}

/** Every keyring the primary device publishes over a first start, an approval and a revocation. */
async function publishedLifecycle(): Promise<AuthorizedSenderKeyring[]> {
  const directory = mkdtempSync(join(tmpdir(), 'relay-keyring-origin-'))
  try {
    const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
    const { signing, approval } = await browserApproval()
    const adea = cloud([approval])
    await publishManagedRelayKeyring(
      keyringInput(statePath, adea.fetchImpl, '2026-10-30T22:00:00.000Z')
    )
    await answerRelaySessionApprovals({
      ...keyringInput(statePath, adea.fetchImpl, '2026-10-30T22:01:00.000Z'),
      confirm: async () => true,
    })
    await revokeRelaySessionKey({
      ...keyringInput(statePath, adea.fetchImpl, '2026-10-30T22:02:00.000Z'),
      senderKeyId: await relaySigningKeyId('session', signing.publicKey),
    })
    return adea.published
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe('local and published keyrings', () => {
  test('never share a revision, so a host never holds two different keyrings at one revision', async () => {
    const { keyring: local } = await signLocalKeyring(target)
    const published = await publishedLifecycle()
    // First revision, the approval, and the revocation (each publish of a revision is recorded).
    expect(new Set(published.map((keyring) => keyring.revision)).size).toBe(3)
    // Before, the local keyring was revision 2 and the first approval signed revision 2 too.
    expect(published.map((keyring) => keyring.revision)).not.toContain(local.revision)
    // Every published revision is newer than the local keyring, so the host keeps it.
    for (const keyring of published) expect(keyring.revision).toBeGreaterThan(local.revision)
  })
})

/** The loopback keyring exactly as releases up to v0.124.1 signed it. */
async function legacyLocalKeyring(): Promise<AuthorizedSenderKeyring> {
  const { keyring } = await signLocalKeyring(target)
  const { signature: _signature, ...body } = keyring
  const primary = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
  return signAuthorizedSenderKeyring(
    {
      ...body,
      revision: LEGACY_LOCAL_KEYRING_REVISION,
      issuedAt: LEGACY_LOCAL_KEYRING_ISSUED_AT,
      entries: body.entries.map((entry) => ({
        ...entry,
        approvedAt: LEGACY_LOCAL_KEYRING_ISSUED_AT,
      })),
    },
    primary
  )
}

describe('the loopback keyring', () => {
  test('is revision 1 issued at the epoch, the same bytes on every start', async () => {
    const { keyring } = await signLocalKeyring(target)
    expect(keyring.revision).toBe(LOCAL_KEYRING_REVISION)
    expect(keyring.issuedAt).toBe(LOCAL_KEYRING_ISSUED_AT)
    expect(keyringOrigin(keyring)).toBe('local')
    expect((await signLocalKeyring(target)).keyring).toEqual(keyring)
    await verifyAuthorizedSenderKeyring({
      keyring,
      pinned: await pinned(),
      workspaceId: CP_WORKSPACE,
    })
  })

  test('one a host kept from an earlier release still verifies, and lists every key this session signs with', async () => {
    const legacy = await legacyLocalKeyring()
    expect(legacy.revision).toBe(2)
    expect(legacy.issuedAt).toBe('2026-01-01T00:00:00.000Z')
    expect(keyringOrigin(legacy)).toBe('legacy_local')
    await verifyAuthorizedSenderKeyring({
      keyring: legacy,
      pinned: await pinned(),
      workspaceId: CP_WORKSPACE,
    })
    const { keyring, approver } = await signLocalKeyring(target)
    expect(legacy.entries.map((entry) => entry.senderKeyId)).toEqual(
      keyring.entries.map((entry) => entry.senderKeyId)
    )
    expect(legacy.entries.map((entry) => entry.senderKeyId)).toContain(approver.signing.keyId)

    // Such a host refuses the lower revision (400) and keeps its own; the session still opens.
    const held: { keyring: AuthorizedSenderKeyring } = { keyring: legacy }
    const fetchImpl = (async (_url: URL, init: RequestInit) => {
      const offered = JSON.parse(String(init.body)) as AuthorizedSenderKeyring
      if (offered.revision < held.keyring.revision) return new Response(null, { status: 400 })
      held.keyring = offered
      return new Response(null, { status: 204 })
    }) as unknown as typeof fetch
    const session = await openLocalHostSession(target, { fetchImpl })
    expect(held.keyring).toBe(legacy)
    expect(session.keyring.revision).toBe(LOCAL_KEYRING_REVISION)
  })
})

describe('the published keyring', () => {
  test('is never taken for a loopback keyring', async () => {
    const published = await publishedLifecycle()
    expect(published.length).toBeGreaterThan(0)
    for (const keyring of published) {
      expect(keyringOrigin(keyring)).toBe('cloud')
      expect(keyring.revision).toBeGreaterThanOrEqual(CLOUD_KEYRING_FIRST_REVISION)
      expect(keyring.revision).toBeGreaterThan(LEGACY_LOCAL_KEYRING_REVISION)
    }
  })

  test('is never signed at the loopback keyring issue time, even with a clock at the epoch', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-keyring-epoch-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const adea = cloud()
      await expect(
        publishManagedRelayKeyring(keyringInput(statePath, adea.fetchImpl, LOCAL_KEYRING_ISSUED_AT))
      ).rejects.toThrow('PI_RELAY_KEYRING_RESERVED')
      expect(adea.published).toEqual([])
      expect(() =>
        assertCloudKeyringBody({ revision: 2, issuedAt: '2026-10-30T22:00:00.000Z' })
      ).toThrow('PI_RELAY_KEYRING_RESERVED')
      expect(() =>
        assertCloudKeyringBody({ revision: 9, issuedAt: LEGACY_LOCAL_KEYRING_ISSUED_AT })
      ).toThrow('PI_RELAY_KEYRING_RESERVED')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('a stored one below the first published revision is carried forward with its entries', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-keyring-carry-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      // Revision 2 as an earlier release published it: the device and one approved browser.
      const primary = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
      const encryption = await relayEncryptionKeyPairFromPrivateKey(
        identity.relaySecrets.encryptionPrivateKey
      )
      const { signing } = await browserApproval()
      const old = await signAuthorizedSenderKeyring(
        {
          keyringVersion: 1,
          workspaceId: CP_WORKSPACE,
          revision: 2,
          issuedAt: '2026-10-29T10:00:00.000Z',
          primaryDeviceId: NODE_REF,
          primarySigningKeyId: primary.keyId,
          entries: [
            {
              senderKeyId: primary.keyId,
              kind: 'device',
              principalId: 'user:user-1',
              deviceId: NODE_REF,
              signingPublicKey: primary.publicKey,
              encryptionKeyId: encryption.keyId,
              encryptionPublicKey: encryption.publicKey,
              approvedAt: '2026-10-29T09:00:00.000Z',
            },
            {
              senderKeyId: signing.keyId,
              kind: 'session',
              principalId: 'user:user-1',
              signingPublicKey: signing.publicKey,
              approvedAt: '2026-10-29T10:00:00.000Z',
            },
          ],
        },
        primary
      )
      writeFileSync(statePath, `${JSON.stringify(old)}\n`)
      const adea = cloud()
      const input = keyringInput(statePath, adea.fetchImpl, '2026-10-31T00:00:00.000Z')
      expect(await publishManagedRelayKeyring(input)).toBe('published')
      const carried = await verifyAuthorizedSenderKeyring({
        keyring: adea.published[0],
        pinned: await pinned(),
        workspaceId: CP_WORKSPACE,
        minimumRevision: old.revision,
      })
      expect(carried.revision).toBe(CLOUD_KEYRING_FIRST_REVISION)
      expect(carried.entries).toEqual(old.entries)
      // The same bytes on every call, so two callers never sign different keyrings at revision 3.
      expect(carried.issuedAt).toBe(old.issuedAt)
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual(carried)
      expect(await publishManagedRelayKeyring(input)).toBe('published')
      expect(adea.published[1]).toEqual(carried)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

test('whether names are sealed is a yes, a no, or a failure when Adea cannot tell', async () => {
  const ask = (status: number, body: unknown) =>
    workspaceSealsNames({
      cloudOrigin: 'https://adea.test',
      session: { accessToken: 'token' },
      workspaceId: WORKSPACE,
      pairing,
      identity,
      statePath: '/nonexistent',
      fetchImpl: async () => Response.json(body, { status }),
    } as never)
  expect(await ask(200, { keyring: {}, approvers: [], sealedNames: true })).toBe(true)
  expect(await ask(200, { keyring: null, approvers: [], sealedNames: false })).toBe(false)
  // From before sealed names, and without a relay.
  expect(await ask(200, { keyring: null, approvers: [] })).toBe(false)
  expect(await ask(404, {})).toBe(false)
  expect(await ask(503, { code: 'relay_not_configured' })).toBe(false)
  for (const [status, body] of [
    [200, { keyring: {}, approvers: [], sealedNames: null }],
    [503, { code: 'workspace_unavailable' }],
  ] as const)
    await expect(ask(status, body)).rejects.toThrow('RELAY_KEYRING_UNAVAILABLE')
})
