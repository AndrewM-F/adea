import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  certifyKeyringManagers,
  encodeBase64Url,
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyId,
  keyringDigest,
  keyringHead,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  verifyAuthorizedSenderKeyring,
  type AuthorizedSenderKey,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { createRelayApprovalQueue } from '../shell/src/pi-device/relay-approval-queue'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import { contentKeyStatePath } from '../shell/src/pi-device/relay-content-keys'
import {
  answerRelaySessionApprovals,
  approvedOwnSessionManager,
  KEYRING_PATH_REQUIRED_FROM,
  keyringBackupPath,
  keyringHeadPath,
  keyringPathFrom,
  managedKeyring,
  publishManagedRelayKeyring,
  seedPairingKeyringHead,
  verifiedRelayKeyring,
  revokeDepartedMembers,
  setRelayDeviceManager,
  requestRelayDeviceApproval,
  relayDeviceEnrolled,
  revokeRelaySessionKey,
  type RelaySessionApprovalPrompt,
} from '../shell/src/pi-device/relay-keyring'
import {
  piRelayEncryptionKeySigningInput,
  piRelayKeyFingerprint,
} from '../../../packages/types/src/pi-device-relay'

const WORKSPACE = '3f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const NODE_REF = 'rnr_01JABCDEF0123456789ABCDEFH'
const OTHER_NODE = 'rnr_01JABCDEF0123456789ABCDEFJ'
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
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

/** Adea's content key wraps: kept on PUT, and each device reads back those addressed to it. */
function contentKeyStore() {
  const wraps: Array<{ recipientKeyId: string }> = []
  return (url: string, init: RequestInit): Response | undefined => {
    const [, rest] = new URL(url).pathname.split('/relay/content-keys')
    if (rest === undefined) return undefined
    if (init.method === 'PUT') {
      wraps.push(...JSON.parse(String(init.body)).wraps)
      return new Response(null, { status: 204 })
    }
    const keyId = decodeURIComponent(rest.slice(1))
    return Response.json({ wraps: wraps.filter((wrap) => wrap.recipientKeyId === keyId) })
  }
}

/** A fake Adea; `sent` holds only the keyring revisions written to it, not reads or wraps. */
function cloud(status = 200) {
  const sent: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (init.method === 'PUT' && new URL(url).pathname.endsWith('/relay/keyring'))
      sent.push({ url, init })
    return Response.json(status === 202 ? { delivered: false } : {}, { status })
  }) as unknown as typeof fetch
  return { sent, fetchImpl }
}

async function publish(
  statePath: string,
  overrides: Partial<Parameters<typeof publishManagedRelayKeyring>[0]> = {}
) {
  return publishManagedRelayKeyring({
    cloudOrigin: 'https://octy.ink',
    shellOrigin: 'http://127.0.0.1:4789',
    session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
    workspaceId: WORKSPACE,
    pairing,
    identity,
    statePath,
    now: () => new Date('2026-10-30T22:00:00.000Z'),
    ...overrides,
  })
}

describe('manager device sender keyring', () => {
  test('an idle approval round fetches only pending approvals, never members', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-idle-'))
    try {
      const calls: string[] = []
      const result = await answerRelaySessionApprovals({
        cloudOrigin: 'https://octy.ink',
        shellOrigin: 'http://127.0.0.1:4789',
        session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
        workspaceId: WORKSPACE,
        pairing,
        identity,
        statePath: join(directory, 'keyring.json'),
        fetchImpl: (async (url: string) => {
          calls.push(url)
          return Response.json({ approvals: [], members: [] })
        }) as unknown as typeof fetch,
        confirm: async () => {
          throw new Error('idle round must not prompt')
        },
      })
      expect(result).toEqual({ approved: 0, declined: 0 })
      expect(calls).toEqual([
        `https://octy.ink/api/v1/workspaces/${WORKSPACE}/relay/session-approvals?members=all`,
      ])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('a refused approval round names the step that refused it (adea#454)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-refused-'))
    try {
      const steps: string[] = []
      const result = await answerRelaySessionApprovals({
        cloudOrigin: 'https://octy.ink',
        shellOrigin: 'http://127.0.0.1:4789',
        session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
        workspaceId: WORKSPACE,
        pairing,
        identity,
        statePath: join(directory, 'keyring.json'),
        fetchImpl: (async () => Response.json({}, { status: 403 })) as unknown as typeof fetch,
        confirm: async () => false,
        onRefused: (step) => void steps.push(step),
      })
      expect(result).toBe('refused')
      expect(steps).toEqual(['list_http_403'])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('the primary signs a first revision listing itself, which every device verifies', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-keyring-'))
    try {
      const statePath = join(directory, 'relay', `${CP_WORKSPACE}.keyring.json`)
      const target = cloud(202)
      expect(await publish(statePath, { fetchImpl: target.fetchImpl })).toBe('kept')
      expect(target.sent[0]!.url).toBe(
        `https://octy.ink/api/v1/workspaces/${WORKSPACE}/relay/keyring`
      )
      expect(target.sent[0]!.init.method).toBe('PUT')
      const published = JSON.parse(String(target.sent[0]!.init.body))
      const keyId = await relaySigningKeyId('device', identity.signingPublicKey)
      const keyring = await verifyAuthorizedSenderKeyring({
        keyring: published,
        pinned: { primaryDeviceId: NODE_REF, keyId, publicKey: identity.signingPublicKey },
        workspaceId: CP_WORKSPACE,
      })
      const encryption = await relayEncryptionKeyPairFromPrivateKey(
        identity.relaySecrets.encryptionPrivateKey
      )
      expect(keyring.revision).toBe(3)
      expect(keyring.entries).toEqual([
        {
          senderKeyId: keyId,
          kind: 'device',
          principalId: 'user:user-1',
          deviceId: NODE_REF,
          signingPublicKey: identity.signingPublicKey,
          encryptionKeyId: encryption.keyId,
          encryptionPublicKey: identity.encryptionPublicKey,
          approvedAt: '2026-10-30T22:00:00.000Z',
        },
      ])
      // Nothing secret goes with it.
      const body = String(target.sent[0]!.init.body)
      expect(body).not.toContain(identity.relaySecrets.signingSeed)
      expect(body).not.toContain(identity.relaySecrets.encryptionPrivateKey)

      // The next start republishes the stored revision unchanged.
      const again = cloud()
      expect(
        await publish(statePath, {
          fetchImpl: again.fetchImpl,
          now: () => new Date('2026-10-31T00:00:00.000Z'),
        })
      ).toBe('published')
      expect(String(again.sent[0]!.init.body)).toBe(body)
      expect(readFileSync(statePath, 'utf8')).toBe(`${body}\n`)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('another machine publishes nothing, and a damaged keyring is never replaced', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-keyring-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const target = cloud()
      expect(
        await publish(statePath, {
          fetchImpl: target.fetchImpl,
          pairing: { ...pairing, relay: { ...pairing.relay, primaryDeviceId: OTHER_NODE } },
        })
      ).toBe('not_manager')
      expect(
        await publish(statePath, {
          fetchImpl: target.fetchImpl,
          pairing: {
            ...pairing,
            relay: { ...pairing.relay, primarySigningPublicKey: 'B'.repeat(43) },
          },
        })
      ).toBe('refused')
      writeFileSync(statePath, '{"keyringVersion":1}')
      expect(await publish(statePath, { fetchImpl: target.fetchImpl })).toBe('refused')
      expect(readFileSync(statePath, 'utf8')).toBe('{"keyringVersion":1}')
      expect(target.sent).toHaveLength(0)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('manager device keyring on disk', () => {
  test('each revision is kept with a last-good copy that a damaged or lost file falls back to', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-keyring-bak-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      expect(await publish(statePath, { fetchImpl: cloud().fetchImpl })).toBe('published')
      const good = readFileSync(statePath, 'utf8')
      expect(readFileSync(keyringBackupPath(statePath), 'utf8')).toBe(good)

      // A torn write: half the file. The copy is used, the file restored, and the same signed
      // revision is published rather than a new first one.
      writeFileSync(statePath, good.slice(0, Math.floor(good.length / 2)))
      const torn = cloud()
      expect(await publish(statePath, { fetchImpl: torn.fetchImpl })).toBe('published')
      expect(`${String(torn.sent[0]!.init.body)}\n`).toBe(good)
      expect(readFileSync(statePath, 'utf8')).toBe(good)

      // A lost file is restored the same way.
      rmSync(statePath)
      const lost = cloud()
      expect(await publish(statePath, { fetchImpl: lost.fetchImpl })).toBe('published')
      expect(`${String(lost.sent[0]!.init.body)}\n`).toBe(good)

      // With both damaged, nothing is replaced and nothing is published.
      writeFileSync(statePath, '{"keyringVersion":1}')
      writeFileSync(keyringBackupPath(statePath), '{')
      const both = cloud()
      expect(await publish(statePath, { fetchImpl: both.fetchImpl })).toBe('refused')
      expect(readFileSync(statePath, 'utf8')).toBe('{"keyringVersion":1}')
      expect(both.sent).toHaveLength(0)
      // No temporary file is ever left behind.
      expect(readdirSync(directory).filter((name) => name.endsWith('.tmp'))).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('an unchanged keyring file is verified once, and any change to it is verified again', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-keyring-proven-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      expect(await publish(statePath, { fetchImpl: cloud().fetchImpl })).toBe('published')
      const verify = spyOn(globalThis.crypto.subtle, 'verify')
      let repeated = 0
      try {
        for (let index = 0; index < 5; index += 1)
          expect(await publish(statePath, { fetchImpl: cloud().fetchImpl })).toBe('published')
        repeated = verify.mock.calls.length
      } finally {
        verify.mockRestore()
      }
      // The first read proves the file the first publish wrote; before, each of the five did.
      expect(repeated).toBe(1)
      // A tampered file with the same length is a different text, so it is checked and refused,
      // and the last-good copy is used instead.
      const good = readFileSync(statePath, 'utf8')
      const tampered = good.replace('"revision":3', '"revision":4')
      expect(tampered).not.toBe(good)
      writeFileSync(statePath, tampered)
      const after = cloud()
      expect(await publish(statePath, { fetchImpl: after.fetchImpl })).toBe('published')
      expect(`${String(after.sent[0]!.init.body)}\n`).toBe(good)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('an unchanged fetched keyring is verified once, while tampered, rotated and revoked ones are checked', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-keyring-fetched-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const signer = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
      const issuedAt = '2026-12-02T10:00:00.000Z'
      const entries: AuthorizedSenderKey[] = []
      for (let index = 0; index < 24; index += 1) {
        if (index === 0) {
          const encryption = await relayEncryptionKeyPairFromPrivateKey(
            identity.relaySecrets.encryptionPrivateKey
          )
          entries.push({
            senderKeyId: signer.keyId,
            kind: 'device',
            principalId: pairing.relay.principalId,
            deviceId: NODE_REF,
            signingPublicKey: signer.publicKey,
            encryptionKeyId: encryption.keyId,
            encryptionPublicKey: encryption.publicKey,
            approvedAt: issuedAt,
          })
          continue
        }
        const kind = index % 4 === 0 ? 'device' : 'session'
        const signing = await relaySigningKeyPairFromSeed(
          kind,
          encodeBase64Url(new Uint8Array(32).fill(index))
        )
        const encryption = await relayEncryptionKeyPairFromPrivateKey(
          encodeBase64Url(new Uint8Array(32).fill(100 + index))
        )
        entries.push({
          senderKeyId: signing.keyId,
          kind,
          principalId: `user:member-${index % 3}`,
          ...(kind === 'device'
            ? { deviceId: `rnr_01JENTRY${String(index).padStart(8, '0')}` }
            : {}),
          signingPublicKey: signing.publicKey,
          encryptionKeyId: encryption.keyId,
          encryptionPublicKey: encryption.publicKey,
          approvedAt: issuedAt,
        })
      }
      const v1 = await signAuthorizedSenderKeyring(
        {
          keyringVersion: 1,
          workspaceId: CP_WORKSPACE,
          revision: 3,
          issuedAt,
          primaryDeviceId: NODE_REF,
          primarySigningKeyId: signer.keyId,
          entries,
        },
        signer
      )
      const certificate = await certifyKeyringManagers({
        keyring: v1,
        revision: 4,
        managers: [
          { deviceId: NODE_REF, signingKeyId: signer.keyId, signingPublicKey: signer.publicKey },
        ],
        signer,
      })
      const signed = await signAuthorizedSenderKeyring(
        {
          keyringVersion: 2,
          workspaceId: CP_WORKSPACE,
          revision: 4,
          previousKeyringDigest: await keyringDigest(v1),
          issuedAt,
          genesisDeviceId: NODE_REF,
          genesisSigningKeyId: signer.keyId,
          signerKeyId: signer.keyId,
          managerChain: [certificate],
          entries,
        },
        signer
      )
      const text = `${JSON.stringify(signed)}\n`
      writeFileSync(statePath, text)
      writeFileSync(keyringBackupPath(statePath), text)
      writeFileSync(keyringHeadPath(statePath), `${JSON.stringify(await keyringHead(signed))}\n`)
      let served: unknown = signed
      const input = {
        cloudOrigin: 'https://octy.ink',
        shellOrigin: 'http://127.0.0.1:4789',
        session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
        workspaceId: WORKSPACE,
        pairing,
        identity,
        statePath,
        fetchImpl: (async (url: string, init: RequestInit = {}) => {
          if (new URL(url).pathname.endsWith('/relay/keyring') && init.method !== 'PUT')
            return Response.json({ keyring: served })
          return Response.json({})
        }) as unknown as typeof fetch,
      }
      expect((await verifiedRelayKeyring(input)).revision).toBe(4)
      const digest = spyOn(globalThis.crypto.subtle, 'digest')
      const verify = spyOn(globalThis.crypto.subtle, 'verify')
      const importKey = spyOn(globalThis.crypto.subtle, 'importKey')
      try {
        for (let index = 0; index < 3; index += 1)
          expect(await verifiedRelayKeyring(input)).toEqual(signed)
        expect(digest.mock.calls.length).toBe(0)
        expect(verify.mock.calls.length).toBe(0)
        expect(importKey.mock.calls.length).toBe(0)

        // A tampered or malformed answer is still checked and refused, never cached or kept.
        for (const bad of [
          { ...signed, revision: 5 },
          { keyringVersion: 2, revision: 5 },
        ]) {
          served = bad
          expect((await verifiedRelayKeyring(input)).revision).toBe(4)
          expect(digest.mock.calls.length).toBeGreaterThan(0)
          expect(readFileSync(statePath, 'utf8')).toBe(text)
        }

        // A genuine newer revision is verified, kept, and then reused while unchanged.
        const extraSigning = await relaySigningKeyPairFromSeed(
          'session',
          encodeBase64Url(new Uint8Array(32).fill(200))
        )
        const extraEncryption = await relayEncryptionKeyPairFromPrivateKey(
          encodeBase64Url(new Uint8Array(32).fill(201))
        )
        const { signature: _signature, ...body } = signed
        const extra: AuthorizedSenderKey = {
          senderKeyId: extraSigning.keyId,
          kind: 'session',
          principalId: pairing.relay.principalId,
          signingPublicKey: extraSigning.publicKey,
          encryptionKeyId: extraEncryption.keyId,
          encryptionPublicKey: extraEncryption.publicKey,
          approvedAt: '2026-12-02T11:00:00.000Z',
        }
        const r5 = await signAuthorizedSenderKeyring(
          {
            ...(body as never),
            revision: 5,
            previousKeyringDigest: await keyringDigest(signed),
            issuedAt: '2026-12-02T11:00:00.000Z',
            entries: [...entries, extra],
          },
          signer
        )
        served = r5
        digest.mockClear()
        verify.mockClear()
        expect((await verifiedRelayKeyring(input)).revision).toBe(5)
        expect(digest.mock.calls.length).toBeGreaterThan(0)
        expect(verify.mock.calls.length).toBeGreaterThan(0)
        expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual(r5)
        // The accepted copy now anchors the same revision, so that verification is cached in turn.
        expect((await verifiedRelayKeyring(input)).revision).toBe(5)
        digest.mockClear()
        verify.mockClear()
        expect((await verifiedRelayKeyring(input)).revision).toBe(5)
        expect(digest.mock.calls.length).toBe(0)
        expect(verify.mock.calls.length).toBe(0)

        // A revocation is kept; an older revision cannot pass from another trust/head context.
        const { signature: _signature5, ...body5 } = r5
        const r6 = await signAuthorizedSenderKeyring(
          {
            ...(body5 as never),
            revision: 6,
            previousKeyringDigest: await keyringDigest(r5),
            issuedAt: '2026-12-02T12:00:00.000Z',
            entries: body5.entries.map((entry) =>
              entry.senderKeyId === extraSigning.keyId
                ? {
                    ...entry,
                    revokedAt: '2026-12-02T12:00:00.000Z',
                    revokedInRevision: 6,
                  }
                : entry
            ),
          },
          signer
        )
        served = r6
        const revoked = await verifiedRelayKeyring(input)
        expect(revoked.revision).toBe(6)
        expect(
          revoked.entries.find((entry) => entry.senderKeyId === extraSigning.keyId)
        ).toMatchObject({ revokedAt: '2026-12-02T12:00:00.000Z', revokedInRevision: 6 })
        served = r5
        expect((await verifiedRelayKeyring(input)).revision).toBe(6)
        expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual(r6)
      } finally {
        digest.mockRestore()
        verify.mockRestore()
        importKey.mockRestore()
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  async function overlapRevisions() {
    const signer = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
    const encryption = await relayEncryptionKeyPairFromPrivateKey(
      identity.relaySecrets.encryptionPrivateKey
    )
    const entry: AuthorizedSenderKey = {
      senderKeyId: signer.keyId,
      kind: 'device',
      principalId: pairing.relay.principalId,
      deviceId: NODE_REF,
      signingPublicKey: signer.publicKey,
      encryptionKeyId: encryption.keyId,
      encryptionPublicKey: encryption.publicKey,
      approvedAt: '2026-12-02T10:00:00.000Z',
    }
    const revision = (number: number) =>
      signAuthorizedSenderKeyring(
        {
          keyringVersion: 1,
          workspaceId: CP_WORKSPACE,
          revision: number,
          issuedAt: '2026-12-02T10:00:00.000Z',
          primaryDeviceId: NODE_REF,
          primarySigningKeyId: signer.keyId,
          entries: [entry],
        },
        signer
      )
    return { r3: await revision(3), r4: await revision(4), r5: await revision(5) }
  }

  function overlapInput(statePath: string, replies: Array<(response: Response) => void>) {
    return {
      cloudOrigin: 'https://octy.ink',
      shellOrigin: 'http://127.0.0.1:4789',
      session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
      workspaceId: WORKSPACE,
      pairing,
      identity,
      statePath,
      fetchImpl: (async () => {
        return await new Promise<Response>((resolve) => replies.push(resolve))
      }) as unknown as typeof fetch,
    }
  }

  /** Waits for a read to reach Adea, so `replies` keeps the order in which the reads were started. */
  async function requested(replies: readonly unknown[], count: number) {
    for (let wait = 0; replies.length < count && wait < 1000; wait += 1) await Bun.sleep(1)
    expect(replies).toHaveLength(count)
  }

  async function writeAccepted(statePath: string, keyring: unknown) {
    const text = `${JSON.stringify(keyring)}\n`
    writeFileSync(statePath, text)
    writeFileSync(keyringBackupPath(statePath), text)
    writeFileSync(
      keyringHeadPath(statePath),
      `${JSON.stringify(await keyringHead(keyring as never))}\n`
    )
  }

  test('overlapping verified reads keep the newer accepted keyring when the older reply lands last', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-keyring-overlap-verified-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const { r3, r4, r5 } = await overlapRevisions()
      await writeAccepted(statePath, r3)
      const replies: Array<(response: Response) => void> = []
      const input = overlapInput(statePath, replies)
      const newer = verifiedRelayKeyring(input)
      await requested(replies, 1)
      const older = verifiedRelayKeyring(input)
      await requested(replies, 2)
      replies[0]!(Response.json({ keyring: r5 }))
      expect((await newer).revision).toBe(5)
      replies[1]!(Response.json({ keyring: r4 }))
      // The older reply is checked against the head the newer read kept and is not accepted.
      expect((await older).revision).toBe(3)
      const expected = `${JSON.stringify(r5)}\n`
      expect(readFileSync(statePath, 'utf8')).toBe(expected)
      expect(readFileSync(keyringBackupPath(statePath), 'utf8')).toBe(expected)
      expect(JSON.parse(readFileSync(keyringHeadPath(statePath), 'utf8'))).toEqual(
        await keyringHead(r5)
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('overlapping managed reads keep the newer accepted keyring when the older reply lands last', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-keyring-overlap-managed-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const { r3, r4, r5 } = await overlapRevisions()
      await writeAccepted(statePath, r3)
      const replies: Array<(response: Response) => void> = []
      const input = overlapInput(statePath, replies)
      const newer = managedKeyring(input)
      await requested(replies, 1)
      const older = managedKeyring(input)
      await requested(replies, 2)
      replies[0]!(Response.json({ keyring: r5 }))
      expect(await newer).toMatchObject({ keyring: { revision: 5 } })
      replies[1]!(Response.json({ keyring: r4 }))
      // The older reply is checked against the head the newer read kept and is not accepted.
      expect(await older).toMatchObject({ keyring: { revision: 3 } })
      const expected = `${JSON.stringify(r5)}\n`
      expect(readFileSync(statePath, 'utf8')).toBe(expected)
      expect(readFileSync(keyringBackupPath(statePath), 'utf8')).toBe(expected)
      expect(JSON.parse(readFileSync(keyringHeadPath(statePath), 'utf8'))).toEqual(
        await keyringHead(r5)
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('cloud requests carry a deadline and refuse redirects', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-keyring-deadline-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const target = cloud()
      expect(await publish(statePath, { fetchImpl: target.fetchImpl })).toBe('published')
      expect(target.sent[0]!.init.redirect).toBe('error')
      expect(target.sent[0]!.init.signal).toBeInstanceOf(AbortSignal)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('manager device session approvals', () => {
  /** One browser of the person's asking for the keys, and a round asking through the app's queue. */
  async function waitingRound(directory: string) {
    const browser = await generateRelaySigningKeyPair('session')
    const encryption = await generateRelayEncryptionKeyPair()
    const signature = await crypto.subtle.sign(
      'Ed25519',
      browser.privateKey,
      piRelayEncryptionKeySigningInput(browser.publicKey, encryption.publicKey)
    )
    const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
    const contentKeys = contentKeyStore()
    const deleted: string[] = []
    let open = true
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const kept = contentKeys(url, init)
      if (kept) return kept
      if (init.method === 'DELETE') deleted.push(url)
      if (init.method !== 'GET') return Response.json({})
      return Response.json({
        approvals: !open
          ? []
          : [
              {
                requestId: 'a'.repeat(32),
                principalId: 'user:user-1',
                label: 'Laptop browser',
                signingPublicKey: browser.publicKey,
                encryptionPublicKey: encryption.publicKey,
                encryptionKeySignature: encodeBase64Url(new Uint8Array(signature)),
                requestedAt: '2026-10-30T21:59:00.000Z',
                expiresAt: '2026-10-30T22:09:00.000Z',
              },
            ],
      })
    }) as unknown as typeof fetch
    const queue = createRelayApprovalQueue({ timeoutMs: 400 })
    const stopped = new AbortController()
    const round = answerRelaySessionApprovals({
      cloudOrigin: 'https://octy.ink',
      shellOrigin: 'http://127.0.0.1:4789',
      session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
      workspaceId: WORKSPACE,
      pairing,
      identity,
      statePath,
      now: () => new Date('2026-10-30T22:00:00.000Z'),
      fetchImpl,
      confirm: queue.confirm,
      signal: stopped.signal,
      recheckMs: 10,
    })
    while (queue.list().length === 0) await Bun.sleep(1)
    return { queue, round, stopped, deleted, answeredElsewhere: () => (open = false) }
  }

  test('a request another manager answered leaves this machine while it still asks', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-elsewhere-'))
    try {
      const asked = await waitingRound(directory)
      await Bun.sleep(40)
      expect(asked.queue.list()).toHaveLength(1)
      asked.answeredElsewhere()
      await Bun.sleep(60)
      expect(asked.queue.list()).toEqual([])
      expect(await asked.round).toEqual({ approved: 0, declined: 0 })
      expect(asked.deleted).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('stopping withdraws the question and leaves the request for another manager', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-stopped-'))
    try {
      const asked = await waitingRound(directory)
      asked.stopped.abort()
      expect(asked.queue.list()).toEqual([])
      expect(await asked.round).toEqual({ approved: 0, declined: 0 })
      expect(asked.deleted).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('members confirmed by its person are added in a new signed revision, scoped by role', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-approvals-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const browser = await generateRelaySigningKeyPair('session')
      const phone = await generateRelaySigningKeyPair('session')
      const stranger = await generateRelaySigningKeyPair('session')
      const colleague = await generateRelaySigningKeyPair('session')
      const vouched = async (signing: typeof browser) => {
        const encryption = await generateRelayEncryptionKeyPair()
        const signature = new Uint8Array(
          await crypto.subtle.sign(
            'Ed25519',
            signing.privateKey,
            piRelayEncryptionKeySigningInput(signing.publicKey, encryption.publicKey)
          )
        )
        return {
          signingPublicKey: signing.publicKey,
          encryptionPublicKey: encryption.publicKey,
          encryptionKeySignature: encodeBase64Url(signature),
        }
      }
      const browserKeys = await vouched(browser)
      const phoneKeys = await vouched(phone)
      const strangerKeys = await vouched(stranger)
      const colleagueKeys = await vouched(colleague)
      // Adea swaps in its own encryption key: the browser's signature no longer covers it.
      const swapped = {
        ...(await vouched(browser)),
        encryptionPublicKey: (await generateRelayEncryptionKeyPair()).publicKey,
      }
      const approval = (id: string, principalId: string, keys: typeof browserKeys) => ({
        requestId: id.repeat(32),
        principalId,
        label: 'Laptop browser',
        ...keys,
        requestedAt: '2026-10-30T21:59:00.000Z',
        expiresAt: '2026-10-30T22:09:00.000Z',
      })
      let danaRole = 'member'
      const sent: Array<{ url: string; method: string; body?: string }> = []
      const contentKeys = contentKeyStore()
      const fetchImpl = (async (url: string, init: RequestInit) => {
        sent.push({ url, method: String(init.method), body: init.body as string | undefined })
        const kept = contentKeys(url, init)
        if (kept) return kept
        if (init.method === 'GET' && url.endsWith('/members'))
          return Response.json({
            members: [
              { displayName: 'Andrew', role: 'owner', userId: 'user-1' },
              { displayName: 'Dana', role: danaRole, userId: 'member-2' },
            ],
          })
        if (init.method === 'GET')
          return Response.json({
            approvals: [
              approval('d', 'user:user-1', swapped),
              approval('a', 'user:user-1', browserKeys),
              approval('b', 'user:user-1', phoneKeys),
              // Adea cannot slip in the key of someone who is not a member.
              approval('c', 'user:someone-else', strangerKeys),
              approval('e', 'user:member-2', colleagueKeys),
              { malformed: true },
            ],
          })
        return Response.json({}, { status: 200 })
      }) as unknown as typeof fetch
      const prompts: RelaySessionApprovalPrompt[] = []
      const answer = () =>
        answerRelaySessionApprovals({
          cloudOrigin: 'https://octy.ink',
          shellOrigin: 'http://127.0.0.1:4789',
          session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
          workspaceId: WORKSPACE,
          pairing,
          identity,
          statePath,
          now: () => new Date('2026-10-30T22:00:00.000Z'),
          fetchImpl,
          // The person approves the browser and the colleague, and declines the phone.
          confirm: async (prompt) => {
            prompts.push(prompt)
            return prompt.sessionFingerprint !== (await piRelayKeyFingerprint(phone.publicKey))
          },
        })
      expect(await answer()).toEqual({ approved: 2, declined: 3 })
      // The approvals were listed for every member.
      expect(sent.some((call) => call.url.endsWith('/session-approvals?members=all'))).toBe(true)
      // The person saw both fingerprints, and was never asked about someone who is not a member.
      expect(prompts).toEqual([
        {
          workspaceId: WORKSPACE,
          requestId: 'a'.repeat(32),
          kind: 'session',
          memberName: 'Andrew',
          isSelf: true,
          access: 'commands',
          label: 'Laptop browser',
          sessionFingerprint: await piRelayKeyFingerprint(browser.publicKey),
          deviceFingerprint: await piRelayKeyFingerprint(identity.signingPublicKey),
          requestedAt: '2026-10-30T21:59:00.000Z',
        },
        expect.objectContaining({
          sessionFingerprint: await piRelayKeyFingerprint(phone.publicKey),
        }),
        expect.objectContaining({
          memberName: 'Dana',
          isSelf: false,
          access: 'own',
          sessionFingerprint: await piRelayKeyFingerprint(colleague.publicKey),
        }),
      ])
      const keyId = await relaySigningKeyId('device', identity.signingPublicKey)
      const published = sent.findLast(
        (call) => call.method === 'PUT' && call.url.endsWith('/relay/keyring')
      )!
      const keyring = await verifyAuthorizedSenderKeyring({
        keyring: JSON.parse(published.body!),
        pinned: { primaryDeviceId: NODE_REF, keyId, publicKey: identity.signingPublicKey },
        workspaceId: CP_WORKSPACE,
      })
      expect(keyring.revision).toBe(5)
      // The colleague, a plain member, commands only machines they paired.
      expect(
        keyring.entries.map((entry) => [entry.kind, entry.principalId, entry.scope ?? 'commands'])
      ).toEqual([
        ['device', 'user:user-1', 'commands'],
        ['session', 'user:user-1', 'commands'],
        ['session', 'user:member-2', 'own'],
      ])
      expect(keyring.entries[1]!.signingPublicKey).toBe(browser.publicKey)
      // The content key is wrapped only to the encryption key the browser itself vouched for.
      expect(keyring.entries[1]!.encryptionPublicKey).toBe(browserKeys.encryptionPublicKey)
      expect(JSON.parse(readFileSync(statePath, 'utf8')).revision).toBe(5)
      // Every answered request is removed, under the member who asked.
      expect(
        sent
          .filter((call) => call.method === 'DELETE')
          .map((call) => new URL(call.url).pathname.slice(-32) + new URL(call.url).search)
      ).toEqual([
        `${'d'.repeat(32)}?principal=user%3Auser-1`,
        `${'a'.repeat(32)}?principal=user%3Auser-1`,
        `${'b'.repeat(32)}?principal=user%3Auser-1`,
        `${'c'.repeat(32)}?principal=user%3Asomeone-else`,
        `${'e'.repeat(32)}?principal=user%3Amember-2`,
      ])

      // Asked again for a key already approved: no prompt, no new revision.
      prompts.length = 0
      sent.length = 0
      expect(await answer()).toEqual({ approved: 0, declined: 2 })
      expect(prompts.map((prompt) => prompt.sessionFingerprint)).toEqual([
        await piRelayKeyFingerprint(phone.publicKey),
      ])
      expect(sent.some((call) => call.method === 'PUT')).toBe(false)

      // After a restart the desktop window recognises its own approved session from the keyring:
      // only the person's own live session with command access answers this machine's fingerprint.
      const keyringInput = {
        cloudOrigin: 'https://octy.ink',
        shellOrigin: 'http://127.0.0.1:4789',
        session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
        workspaceId: WORKSPACE,
        pairing,
        identity,
        statePath,
        fetchImpl,
      }
      const ownSession = async (signing: typeof browser) =>
        approvedOwnSessionManager(keyringInput, await piRelayKeyFingerprint(signing.publicKey))
      expect(await ownSession(browser)).toBe(await piRelayKeyFingerprint(identity.signingPublicKey))
      expect(await ownSession(phone)).toBeNull()
      expect(await ownSession(colleague)).toBeNull()
      expect(await ownSession(stranger)).toBeNull()
      expect(
        await approvedOwnSessionManager(
          {
            ...keyringInput,
            pairing: { ...pairing, runtimeNodeRefId: OTHER_NODE },
            identity: derivePiDeviceIdentity(Buffer.alloc(32, 9)),
          },
          await piRelayKeyFingerprint(browser.publicKey)
        )
      ).toBeNull()

      // The colleague becomes an admin and asks again: a person approves, and the same key is no
      // longer limited to their own machines.
      danaRole = 'admin'
      prompts.length = 0
      expect(await answer()).toEqual({ approved: 1, declined: 2 })
      expect(prompts.map((prompt) => [prompt.memberName, prompt.access])).toEqual([
        ['Andrew', 'commands'],
        ['Dana', 'commands'],
      ])
      const widened = JSON.parse(readFileSync(statePath, 'utf8'))
      expect(widened.revision).toBe(6)
      expect(
        widened.entries.map((entry: { principalId: string; scope?: string }) => [
          entry.principalId,
          entry.scope,
        ])
      ).toEqual([
        ['user:user-1', undefined],
        ['user:user-1', undefined],
        ['user:member-2', undefined],
      ])

      // The colleague leaves the workspace: their key is revoked and the content key rotates.
      sent.length = 0
      const departedFetch = (async (url: string, init: RequestInit) => {
        sent.push({ url, method: String(init.method), body: init.body as string | undefined })
        const kept = contentKeys(url, init)
        if (kept) return kept
        if (url.endsWith('/members'))
          return Response.json({
            members: [{ displayName: 'Andrew', role: 'owner', userId: 'user-1' }],
          })
        return Response.json({}, { status: 200 })
      }) as unknown as typeof fetch
      const departures = () =>
        revokeDepartedMembers({
          cloudOrigin: 'https://octy.ink',
          shellOrigin: 'http://127.0.0.1:4789',
          session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
          workspaceId: WORKSPACE,
          pairing,
          identity,
          statePath,
          now: () => new Date('2026-10-30T22:05:00.000Z'),
          fetchImpl: departedFetch,
        })
      expect(await departures()).toEqual({ revoked: 1 })
      const revoked = JSON.parse(readFileSync(statePath, 'utf8'))
      expect(revoked.revision).toBe(7)
      expect(
        revoked.entries.map((entry: { principalId: string; revokedAt?: string }) => [
          entry.principalId,
          entry.revokedAt ?? null,
        ])
      ).toEqual([
        ['user:user-1', null],
        ['user:user-1', null],
        ['user:member-2', '2026-10-30T22:05:00.000Z'],
      ])
      expect(JSON.parse(readFileSync(contentKeyStatePath(statePath), 'utf8')).ckv).toBe(2)
      // Nothing more to revoke the next time.
      expect(await departures()).toEqual({ revoked: 0 })

      // The owner removes their browser session at once: it is revoked and the content key rotates.
      const revokeBrowser = () =>
        revokeRelaySessionKey({
          cloudOrigin: 'https://octy.ink',
          shellOrigin: 'http://127.0.0.1:4789',
          session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
          workspaceId: WORKSPACE,
          pairing,
          identity,
          statePath,
          senderKeyId: keyring.entries[1]!.senderKeyId,
          now: () => new Date('2026-10-30T22:06:00.000Z'),
          fetchImpl: departedFetch,
        })
      expect(await revokeBrowser()).toEqual({ revoked: 1 })
      const removed = JSON.parse(readFileSync(statePath, 'utf8'))
      expect(removed.revision).toBe(8)
      expect(removed.entries[1].revokedAt).toBe('2026-10-30T22:06:00.000Z')
      expect(JSON.parse(readFileSync(contentKeyStatePath(statePath), 'utf8')).ckv).toBe(3)
      expect(await revokeBrowser()).toEqual({ revoked: 0 })
      // A revoked session is never recognised again.
      expect(await ownSession(browser)).toBeNull()

      // A machine whose key does not manage the keyring answers nothing.
      expect(
        await answerRelaySessionApprovals({
          cloudOrigin: 'https://octy.ink',
          shellOrigin: 'http://127.0.0.1:4789',
          session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
          workspaceId: WORKSPACE,
          pairing: { ...pairing, runtimeNodeRefId: OTHER_NODE },
          identity: derivePiDeviceIdentity(Buffer.alloc(32, 9)),
          statePath,
          fetchImpl,
          confirm: async () => true,
        })
      ).toBe('not_manager')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("approving another of the member's machines", () => {
  test('the primary can deny, approve a retry, and revoke a second desktop', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-device-approvals-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const second = derivePiDeviceIdentity(Buffer.alloc(32, 9))
      const secondPairing: PiDevicePairing = { ...pairing, runtimeNodeRefId: OTHER_NODE }
      const base = {
        cloudOrigin: 'https://octy.ink',
        shellOrigin: 'http://127.0.0.1:4789',
        session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
        workspaceId: WORKSPACE,
        statePath,
        now: () => new Date('2026-10-30T22:00:00.000Z'),
      }
      const stored = (body: Record<string, unknown>, id: string) => ({
        requestId: id.repeat(32),
        principalId: 'user:user-1',
        ...body,
        requestedAt: '2026-10-30T21:59:00.000Z',
        expiresAt: '2026-10-30T22:09:00.000Z',
      })

      // The second desktop asks with its pairing keys and names itself.
      let asked: Record<string, unknown> | undefined
      const askFetch = (async (url: string, init: RequestInit) => {
        expect(url).toBe(`https://octy.ink/api/v1/workspaces/${WORKSPACE}/relay/session-approvals`)
        asked = JSON.parse(init.body as string)
        return Response.json(stored(asked!, 'a'), { status: 201 })
      }) as unknown as typeof fetch
      const request = await requestRelayDeviceApproval({
        ...base,
        pairing: secondPairing,
        identity: second,
        label: 'Studio desktop',
        fetchImpl: askFetch,
      })
      expect(request).toEqual({
        requestId: 'a'.repeat(32),
        fingerprint: await piRelayKeyFingerprint(second.signingPublicKey),
        expiresAt: '2026-10-30T22:09:00.000Z',
      })
      const secondEncryption = await relayEncryptionKeyPairFromPrivateKey(
        second.relaySecrets.encryptionPrivateKey
      )
      expect(asked).toMatchObject({
        label: 'Studio desktop',
        signingPublicKey: second.signingPublicKey,
        encryptionPublicKey: secondEncryption.publicKey,
        deviceId: OTHER_NODE,
      })
      // A manager never asks itself.
      expect(
        await requestRelayDeviceApproval({
          ...base,
          pairing,
          identity,
          label: 'Primary',
          fetchImpl: askFetch,
        })
      ).toBe('manager')

      let denialSignature: string | undefined
      const legacyMethods: string[] = []
      const legacyFetch = (async (_url: string, init: RequestInit) => {
        if (init.method === 'GET') return Response.json({ approvals: [stored(asked!, 'a')] })
        legacyMethods.push(String(init.method))
        return new Response(null, { status: init.method === 'PUT' ? 405 : 204 })
      }) as unknown as typeof fetch
      expect(
        await answerRelaySessionApprovals({
          ...base,
          pairing,
          identity,
          fetchImpl: legacyFetch,
          confirm: async () => 'denied',
        })
      ).toEqual({ approved: 0, declined: 1 })
      expect(legacyMethods).toEqual(['PUT', 'DELETE'])

      const denyFetch = (async (url: string, init: RequestInit) => {
        if (init.method === 'GET') return Response.json({ approvals: [stored(asked!, 'a')] })
        expect(url).toEndWith(`/session-approvals/${'a'.repeat(32)}?principal=user%3Auser-1`)
        expect(init.method).toBe('PUT')
        denialSignature = init.body as string
        return Response.json({ denied: true })
      }) as unknown as typeof fetch
      expect(
        await answerRelaySessionApprovals({
          ...base,
          pairing,
          identity,
          fetchImpl: denyFetch,
          confirm: async () => 'denied',
        })
      ).toEqual({ approved: 0, declined: 1 })
      expect(denialSignature).toMatch(/^[A-Za-z0-9_-]{86}$/)
      const denied = { ...stored(asked!, 'a'), denialSignature }
      const requester = { ...base, pairing: secondPairing, identity: second }
      const keyringFetch = (async (url: string) => {
        expect(url).toEndWith(`/keyring?approvalRequest=${'a'.repeat(32)}`)
        return Response.json({
          keyring: JSON.parse(readFileSync(statePath, 'utf8')),
          denial: denied,
        })
      }) as unknown as typeof fetch
      expect(
        await relayDeviceEnrolled({ ...requester, fetchImpl: keyringFetch }, 'a'.repeat(32))
      ).toBe('denied')
      const retryFetch = (async (url: string, init: RequestInit) => {
        expect(url).toEndWith(`/session-approvals?retry=${'a'.repeat(32)}`)
        return Response.json(stored(JSON.parse(init.body as string), 'c'), { status: 201 })
      }) as unknown as typeof fetch
      expect(
        await requestRelayDeviceApproval({
          ...requester,
          label: 'Studio desktop',
          retryRequestId: 'a'.repeat(32),
          fetchImpl: retryFetch,
        })
      ).toMatchObject({ requestId: 'c'.repeat(32) })

      // Adea also offers a key claiming to be the primary machine itself: it is never listed.
      const impostor = derivePiDeviceIdentity(Buffer.alloc(32, 11))
      const impostorEncryption = await relayEncryptionKeyPairFromPrivateKey(
        impostor.relaySecrets.encryptionPrivateKey
      )
      const impostorSigning = await relaySigningKeyPairFromSeed(
        'device',
        impostor.relaySecrets.signingSeed
      )
      const impostorRequest = {
        label: 'Primary',
        signingPublicKey: impostor.signingPublicKey,
        encryptionPublicKey: impostorEncryption.publicKey,
        encryptionKeySignature: encodeBase64Url(
          new Uint8Array(
            await crypto.subtle.sign(
              'Ed25519',
              impostorSigning.privateKey,
              piRelayEncryptionKeySigningInput(
                impostor.signingPublicKey,
                impostorEncryption.publicKey
              )
            )
          )
        ),
        deviceId: NODE_REF,
      }

      const sent: Array<{ url: string; method: string; body?: string }> = []
      const contentKeys = contentKeyStore()
      const fetchImpl = (async (url: string, init: RequestInit) => {
        sent.push({ url, method: String(init.method), body: init.body as string | undefined })
        const kept = contentKeys(url, init)
        if (kept) return kept
        if (init.method === 'GET' && url.endsWith('/members'))
          return Response.json({
            members: [
              { displayName: 'Andrew', role: 'owner', userId: 'user-1' },
              { displayName: 'Dana', role: 'member', userId: 'member-2' },
            ],
          })
        if (init.method === 'GET')
          return Response.json({
            approvals: [
              stored(impostorRequest, 'b'),
              // A plain member's machine has no entry to sign: it never holds up the ones after it.
              {
                ...stored(impostorRequest, 'd'),
                principalId: 'user:member-2',
                deviceId: 'rnr_colleague',
              },
              stored(asked!, 'c'),
            ],
          })
        return Response.json({}, { status: 200 })
      }) as unknown as typeof fetch
      const prompts: RelaySessionApprovalPrompt[] = []
      expect(
        await answerRelaySessionApprovals({
          ...base,
          pairing,
          identity,
          fetchImpl,
          confirm: async (prompt) => {
            prompts.push(prompt)
            return true
          },
        })
      ).toEqual({ approved: 1, declined: 1 })
      // The member's machine is told so with a signed denial, without asking this device's person.
      expect(
        sent
          .filter((call) => call.method === 'PUT' && call.url.includes('/session-approvals/'))
          .map((call) => new URL(call.url).pathname.slice(-32) + new URL(call.url).search)
      ).toEqual([`${'d'.repeat(32)}?principal=user%3Amember-2`])
      expect(prompts).toEqual([
        expect.objectContaining({
          requestId: 'c'.repeat(32),
          kind: 'device',
          label: 'Studio desktop',
          sessionFingerprint: await piRelayKeyFingerprint(second.signingPublicKey),
        }),
      ])
      const keyring = JSON.parse(readFileSync(statePath, 'utf8'))
      const secondKeyId = await relaySigningKeyId('device', second.signingPublicKey)
      expect(keyring.revision).toBe(4)
      expect(keyring.entries[1]).toMatchObject({
        senderKeyId: secondKeyId,
        kind: 'device',
        deviceId: OTHER_NODE,
        principalId: 'user:user-1',
        signingPublicKey: second.signingPublicKey,
        encryptionPublicKey: secondEncryption.publicKey,
      })
      // The second desktop verifies the keyring against the pinned primary.
      await verifyAuthorizedSenderKeyring({
        keyring,
        pinned: {
          primaryDeviceId: NODE_REF,
          keyId: await relaySigningKeyId('device', identity.signingPublicKey),
          publicKey: identity.signingPublicKey,
        },
        workspaceId: CP_WORKSPACE,
      })

      // Removing the machine revokes it and rotates the content key; the primary is never revoked.
      const revoke = (senderKeyId: string) =>
        revokeRelaySessionKey({ ...base, pairing, identity, fetchImpl, senderKeyId })
      expect(await revoke(keyring.entries[0].senderKeyId)).toEqual({ revoked: 0 })
      expect(await revoke(secondKeyId)).toEqual({ revoked: 1 })
      const revoked = JSON.parse(readFileSync(statePath, 'utf8'))
      expect(revoked.entries.map((entry: { revokedAt?: string }) => entry.revokedAt)).toEqual([
        undefined,
        '2026-10-30T22:00:00.000Z',
      ])
      expect(JSON.parse(readFileSync(contentKeyStatePath(statePath), 'utf8')).ckv).toBe(2)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

// adea#292: the primary device's background rounds were most of the members route's traffic. The
// roster decides only another member's key, so rounds that cannot touch one never read it.
describe('primary device rounds read the roster only for another member', () => {
  const input = (statePath: string, fetchImpl: typeof fetch) => ({
    cloudOrigin: 'https://octy.ink',
    shellOrigin: 'http://127.0.0.1:4789',
    session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
    workspaceId: WORKSPACE,
    pairing,
    identity,
    statePath,
    now: () => new Date('2026-10-30T22:00:00.000Z'),
    fetchImpl,
  })
  const vouched = async () => {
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
      signingPublicKey: signing.publicKey,
      encryptionPublicKey: encryption.publicKey,
      encryptionKeySignature: encodeBase64Url(signature),
    }
  }
  const approval = async (id: string, principalId: string) => ({
    requestId: id.repeat(32),
    principalId,
    label: 'Phone',
    ...(await vouched()),
    requestedAt: '2026-10-30T21:59:00.000Z',
    expiresAt: '2026-10-30T22:09:00.000Z',
  })
  const roster = {
    members: [
      { displayName: 'Andrew', role: 'owner', userId: 'user-1' },
      { displayName: 'Dana', role: 'member', userId: 'member-2' },
    ],
  }

  test("a keyring of the person's own keys never reads the roster for departures", async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-departures-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const calls: string[] = []
      const fetchImpl = (async (url: string, init: RequestInit) => {
        calls.push(`${init.method} ${new URL(url).pathname}`)
        if (url.endsWith('/members')) return Response.json(roster)
        return Response.json({}, { status: 200 })
      }) as unknown as typeof fetch
      // The first revision lists this device alone, then the person's own phone is approved.
      const own = await approval('a', 'user:user-1')
      const ownFetch = (async (url: string, init: RequestInit) => {
        if (init.method === 'GET' && url.includes('/session-approvals'))
          return Response.json({ approvals: [own] })
        return fetchImpl(url, init)
      }) as unknown as typeof fetch
      expect(
        await answerRelaySessionApprovals({
          ...input(statePath, ownFetch),
          confirm: async () => true,
        })
      ).toEqual({ approved: 1, declined: 0 })
      // Only the person's own request was waiting, so the round never read the roster.
      expect(calls.filter((call) => call.endsWith('/members'))).toEqual([])
      expect(await revokeDepartedMembers(input(statePath, fetchImpl))).toEqual({ revoked: 0 })
      expect(calls.filter((call) => call.endsWith('/members'))).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("another member's request or key still reads the roster every round", async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-departures-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      let members = roster
      const calls: string[] = []
      const colleague = await approval('e', 'user:member-2')
      const fetchImpl = (async (url: string, init: RequestInit) => {
        calls.push(`${init.method} ${new URL(url).pathname}`)
        if (url.endsWith('/members')) return Response.json(members)
        if (init.method === 'GET' && url.includes('/session-approvals'))
          return Response.json({ approvals: [colleague] })
        return Response.json({}, { status: 200 })
      }) as unknown as typeof fetch
      const prompts: RelaySessionApprovalPrompt[] = []
      expect(
        await answerRelaySessionApprovals({
          ...input(statePath, fetchImpl),
          confirm: async (prompt) => {
            prompts.push(prompt)
            return true
          },
        })
      ).toEqual({ approved: 1, declined: 0 })
      // The colleague's role decides their access, so it came from the roster.
      expect(prompts.map((prompt) => [prompt.memberName, prompt.access])).toEqual([['Dana', 'own']])
      expect(calls.filter((call) => call.endsWith('/members'))).toHaveLength(1)
      // The colleague's key is on the keyring, so each departures round reads the roster, and
      // revokes the key once they leave.
      expect(await revokeDepartedMembers(input(statePath, fetchImpl))).toEqual({ revoked: 0 })
      expect(calls.filter((call) => call.endsWith('/members'))).toHaveLength(2)
      members = { members: [roster.members[0]!] }
      expect(await revokeDepartedMembers(input(statePath, fetchImpl))).toEqual({ revoked: 1 })
      expect(calls.filter((call) => call.endsWith('/members'))).toHaveLength(3)
      // A roster that cannot be read refuses the round, as before.
      const fresh = await approval('f', 'user:member-2')
      const offline = (async (url: string, init: RequestInit) => {
        if (url.endsWith('/members')) return Response.json({}, { status: 503 })
        if (init.method === 'GET') return Response.json({ approvals: [fresh] })
        return Response.json({}, { status: 200 })
      }) as unknown as typeof fetch
      expect(
        await answerRelaySessionApprovals({
          ...input(statePath, offline),
          confirm: async () => true,
        })
      ).toBe('refused')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

// adea#503: a plain member's keys command only machines they paired, once every machine reads that.
describe("a plain member's keys", () => {
  const MEMBER_NODE = 'rnr_01JABCDEF0123456789ABCDEFK'
  const memberDevice = derivePiDeviceIdentity(Buffer.alloc(32, 12))
  const input = (statePath: string, fetchImpl: typeof fetch) => ({
    cloudOrigin: 'https://octy.ink',
    shellOrigin: 'http://127.0.0.1:4789',
    session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
    workspaceId: WORKSPACE,
    pairing,
    identity,
    statePath,
    now: () => new Date('2026-10-30T22:00:00.000Z'),
    fetchImpl,
  })
  async function requests() {
    const vouch = async (
      signing: { publicKey: string; privateKey: CryptoKey },
      encryption: string
    ) => ({
      signingPublicKey: signing.publicKey,
      encryptionPublicKey: encryption,
      encryptionKeySignature: encodeBase64Url(
        new Uint8Array(
          await crypto.subtle.sign(
            'Ed25519',
            signing.privateKey,
            piRelayEncryptionKeySigningInput(signing.publicKey, encryption)
          )
        )
      ),
    })
    const times = {
      requestedAt: '2026-10-30T21:59:00.000Z',
      expiresAt: '2026-10-30T22:09:00.000Z',
    }
    const browser = await generateRelaySigningKeyPair('session')
    const device = await relaySigningKeyPairFromSeed(
      'device',
      memberDevice.relaySecrets.signingSeed
    )
    return {
      browser: {
        requestId: 'a'.repeat(32),
        principalId: 'user:member-2',
        label: 'Browser',
        ...(await vouch(browser, (await generateRelayEncryptionKeyPair()).publicKey)),
        ...times,
      },
      machine: {
        requestId: 'b'.repeat(32),
        principalId: 'user:member-2',
        label: 'Dana laptop',
        deviceId: MEMBER_NODE,
        ...(await vouch(device, memberDevice.encryptionPublicKey)),
        ...times,
      },
    }
  }
  function adea(approvals: readonly unknown[]) {
    const state = { role: 'member' as string | null, version: '0.172.0' }
    const contentKeys = contentKeyStore()
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const kept = contentKeys(url, init)
      if (kept) return kept
      if (url.endsWith('/members'))
        return Response.json({
          members: [
            { displayName: 'Andrew', role: 'owner', userId: 'user-1' },
            ...(state.role ? [{ displayName: 'Dana', role: state.role, userId: 'member-2' }] : []),
          ],
        })
      if (url.endsWith('/runtime-nodes'))
        return Response.json({
          nodes: [
            {
              controlPlaneRuntimeNodeRefId: MEMBER_NODE,
              displayName: 'Dana laptop',
              pairingState: 'paired',
              softwareVersion: state.version,
            },
          ],
        })
      if (init.method === 'GET') return Response.json({ approvals })
      return Response.json({}, { status: 200 })
    }) as unknown as typeof fetch
    return { state, fetchImpl }
  }
  const listed = (statePath: string) =>
    JSON.parse(readFileSync(statePath, 'utf8')).entries.map(
      (entry: { kind: string; principalId: string; revokedAt?: string; scope?: string }) => [
        entry.kind,
        entry.principalId,
        entry.revokedAt ? 'revoked' : (entry.scope ?? 'commands'),
      ]
    )

  test('their browser and machine are listed for their own machines, and leave with them', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-own-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const asked = await requests()
      const { state, fetchImpl } = adea([asked.browser, asked.machine])
      const prompts: RelaySessionApprovalPrompt[] = []
      expect(
        await answerRelaySessionApprovals({
          ...input(statePath, fetchImpl),
          confirm: async (prompt) => {
            prompts.push(prompt)
            return true
          },
        })
      ).toEqual({ approved: 2, declined: 0 })
      expect(prompts.map((prompt) => [prompt.kind, prompt.access])).toEqual([
        ['session', 'own'],
        ['device', 'own'],
      ])
      expect(listed(statePath)).toEqual([
        ['device', 'user:user-1', 'commands'],
        ['session', 'user:member-2', 'own'],
        ['device', 'user:member-2', 'own'],
      ])
      // A plain member needs no role to keep them.
      expect(await revokeDepartedMembers(input(statePath, fetchImpl))).toEqual({ revoked: 0 })
      // Their machine never manages the workspace.
      expect(
        await setRelayDeviceManager({
          ...input(statePath, fetchImpl),
          deviceId: MEMBER_NODE,
          manage: true,
        })
      ).toBe('not_owner')
      // Leaving revokes both in one revision.
      const before = JSON.parse(readFileSync(statePath, 'utf8')).revision
      state.role = null
      expect(await revokeDepartedMembers(input(statePath, fetchImpl))).toEqual({ revoked: 2 })
      expect(JSON.parse(readFileSync(statePath, 'utf8')).revision).toBe(before + 1)
      expect(listed(statePath).map((entry: string[]) => entry[2])).toEqual([
        'commands',
        'revoked',
        'revoked',
      ])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('a machine too old to read the limit is denied unasked, and nothing is signed with it', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-own-old-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const asked = await requests()
      const { state, fetchImpl } = adea([asked.machine])
      for (const version of ['0.171.9', '', 'dev']) {
        state.version = version
        expect(
          await answerRelaySessionApprovals({
            ...input(statePath, fetchImpl),
            confirm: async () => {
              throw new Error('a machine that could not be listed must not prompt')
            },
          })
        ).toEqual({ approved: 0, declined: 1 })
      }
      expect(readFileSync(statePath, 'utf8')).not.toContain('"own"')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('while another machine is too old, a browser reads only, and asks again later', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-own-later-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const asked = await requests()
      // The member's machine is approved as an admin's, on a release that is then found too old.
      const machine = adea([asked.machine])
      machine.state.role = 'admin'
      await answerRelaySessionApprovals({
        ...input(statePath, machine.fetchImpl),
        confirm: async () => true,
      })
      const browser = adea([asked.browser])
      browser.state.version = '0.171.0'
      const accesses: string[] = []
      const round = () =>
        answerRelaySessionApprovals({
          ...input(statePath, browser.fetchImpl),
          confirm: async (prompt) => {
            accesses.push(prompt.access)
            return true
          },
        })
      expect(await round()).toEqual({ approved: 1, declined: 0 })
      expect(listed(statePath).at(-1)).toEqual(['session', 'user:member-2', 'content'])
      // Nothing more to give yet, so nobody is asked again.
      expect(await round()).toEqual({ approved: 0, declined: 0 })
      browser.state.version = '0.172.0'
      expect(await round()).toEqual({ approved: 1, declined: 0 })
      expect(accesses).toEqual(['content', 'own'])
      expect(listed(statePath).at(-1)).toEqual(['session', 'user:member-2', 'own'])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('a machine found too old while the person was deciding keeps the limit unsigned', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-own-race-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const asked = await requests()
      const { state, fetchImpl } = adea([asked.machine])
      const steps: string[] = []
      expect(
        await answerRelaySessionApprovals({
          ...input(statePath, async (url, init) => {
            // The request stays listed: closing it would leave the member waiting for nothing.
            if (init?.method === 'DELETE') throw new Error('the request must stay listed')
            return fetchImpl(url, init)
          }),
          onRefused: (step) => steps.push(step),
          confirm: async () => {
            state.version = '0.171.0'
            return true
          },
        })
      ).toBe('refused')
      expect(steps).toEqual(['machine_outdated'])
      expect(readFileSync(statePath, 'utf8')).not.toContain('"own"')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("an admin's older machine waits, unasked, while the keyring holds a limited key", async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-own-join-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const asked = await requests()
      const browser = adea([asked.browser])
      await answerRelaySessionApprovals({
        ...input(statePath, browser.fetchImpl),
        confirm: async () => true,
      })
      const machine = adea([asked.machine])
      machine.state.role = 'admin'
      machine.state.version = '0.171.0'
      let prompts = 0
      const round = () =>
        answerRelaySessionApprovals({
          ...input(statePath, machine.fetchImpl),
          confirm: async () => {
            prompts += 1
            return true
          },
        })
      expect(await round()).toBe('refused')
      expect(prompts).toBe(0)
      machine.state.version = '0.172.0'
      expect(await round()).toEqual({ approved: 1, declined: 0 })
      expect(listed(statePath).at(-1)).toEqual(['device', 'user:member-2', 'commands'])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("a demoted admin's browser and machine go on for them alone", async () => {
    for (const [version, after] of [
      ['0.172.0', 'own'],
      // A machine that cannot read the limit leaves only the revocation.
      ['0.171.0', 'revoked'],
    ] as const) {
      const directory = mkdtempSync(join(tmpdir(), 'relay-own-demoted-'))
      try {
        const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
        const asked = await requests()
        const { state, fetchImpl } = adea([asked.browser, asked.machine])
        state.role = 'admin'
        await answerRelaySessionApprovals({
          ...input(statePath, fetchImpl),
          confirm: async () => true,
        })
        expect(listed(statePath).map((entry: string[]) => entry[2])).toEqual([
          'commands',
          'commands',
          'commands',
        ])
        state.role = 'member'
        state.version = version
        const revision = JSON.parse(readFileSync(statePath, 'utf8')).revision
        expect(await revokeDepartedMembers(input(statePath, fetchImpl))).toEqual({
          revoked: after === 'revoked' ? 2 : 0,
        })
        expect(JSON.parse(readFileSync(statePath, 'utf8')).revision).toBe(revision + 1)
        expect(listed(statePath).map((entry: string[]) => entry[2])).toEqual([
          'commands',
          after,
          after,
        ])
        // Nothing is left to change.
        expect(await revokeDepartedMembers(input(statePath, fetchImpl))).toEqual({ revoked: 0 })
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    }
  })
})

// CP190-F46: a manager device that skipped revisions walks them, so a fork in between is caught.
describe('a keyring more than one revision past the one this device holds', () => {
  const after = '2026-12-08T09:00:00.000Z'
  async function chain() {
    const signer = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
    const v1 = await signAuthorizedSenderKeyring(
      {
        keyringVersion: 1,
        workspaceId: CP_WORKSPACE,
        revision: 3,
        issuedAt: after,
        primaryDeviceId: NODE_REF,
        primarySigningKeyId: signer.keyId,
        entries: [
          {
            senderKeyId: signer.keyId,
            kind: 'device',
            principalId: pairing.relay.principalId,
            deviceId: NODE_REF,
            signingPublicKey: signer.publicKey,
            approvedAt: after,
          },
        ],
      },
      signer
    )
    const c0 = await certifyKeyringManagers({
      keyring: v1,
      revision: 4,
      managers: [
        { deviceId: NODE_REF, signingKeyId: signer.keyId, signingPublicKey: signer.publicKey },
      ],
      signer,
    })
    const managed = (revision: number, previous: `sha256:${string}`, issuedAt = after) =>
      signAuthorizedSenderKeyring(
        {
          keyringVersion: 2 as const,
          workspaceId: CP_WORKSPACE,
          revision,
          previousKeyringDigest: previous,
          issuedAt,
          genesisDeviceId: NODE_REF,
          genesisSigningKeyId: signer.keyId,
          signerKeyId: signer.keyId,
          managerChain: [c0],
          entries: v1.entries,
        },
        signer
      )
    const r4 = await managed(4, await keyringDigest(v1))
    const r5 = await managed(5, await keyringDigest(r4))
    const r6 = await managed(6, await keyringDigest(r5))
    const forked = await managed(6, `sha256:${'1'.repeat(64)}`)
    return { v1, r4, r5, r6, forked, managed }
  }

  /** A fake Adea that serves `newest`, and with `?after=` the revisions it is given. */
  function relay(newest: unknown, revisions: unknown[]) {
    const reads: string[] = []
    const fetchImpl = (async (url: string) => {
      reads.push(new URL(url).search)
      const kept = new URL(url).searchParams.has('after') ? { revisions } : {}
      return Response.json({ keyring: newest, ...kept })
    }) as unknown as typeof fetch
    return { reads, fetchImpl }
  }

  async function verifyFrom(held: unknown, served: ReturnType<typeof relay>) {
    const directory = mkdtempSync(join(tmpdir(), 'relay-keyring-path-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      writeFileSync(statePath, `${JSON.stringify(held)}\n`)
      const keyring = await verifiedRelayKeyring({
        cloudOrigin: 'https://octy.ink',
        shellOrigin: 'http://127.0.0.1:4789',
        session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
        workspaceId: WORKSPACE,
        pairing,
        identity,
        statePath,
        fetchImpl: served.fetchImpl,
      })
      return { revision: keyring.revision, kept: JSON.parse(readFileSync(statePath, 'utf8')) }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  test('the revisions in between are walked, and a fork past the next revision is refused', async () => {
    const { r4, r5, r6, forked } = await chain()
    const genuine = relay(r6, [r5])
    expect(await verifyFrom(r4, genuine)).toEqual({ revision: 6, kept: r6 })
    expect(genuine.reads).toEqual(['', '?after=4'])
    // Revision 6 must name the revision 5 it is walked through: the device keeps revision 4.
    expect((await verifyFrom(r4, relay(forked, [r5]))).revision).toBe(4)
    // A gap Adea does not fill is refused too, never taken as a bare jump.
    expect((await verifyFrom(r4, relay(r6, []))).revision).toBe(4)
    expect((await verifyFrom(r4, relay(r6, [forked]))).revision).toBe(4)
    // The next revision needs no walk.
    const next = relay(r5, [])
    expect((await verifyFrom(r4, next)).revision).toBe(5)
    expect(next.reads).toEqual([''])
  })

  test('a keyring held from before the relay kept its revisions still takes a jump', async () => {
    const { r4, r5, r6, v1, managed } = await chain()
    expect(Date.parse(after)).toBeGreaterThan(Date.parse(KEYRING_PATH_REQUIRED_FROM))
    const old = await managed(4, await keyringDigest(v1), '2026-11-30T09:00:00.000Z')
    expect(keyringPathFrom(old, undefined, r6)).toBeUndefined()
    expect(keyringPathFrom(r4, undefined, r6)).toBe(4)
    expect(keyringPathFrom(r4, await keyringHead(r5), r6)).toBeUndefined()
    expect(keyringPathFrom(v1, undefined, r6)).toBeUndefined()
    expect(keyringPathFrom(undefined, undefined, r6)).toBeUndefined()
  })
})

// CP190-F45: the Pi host's first relay keyring extends the head this machine paired with.
describe('the pairing head seeds the head file the Pi host reads', () => {
  test('written once, only while this machine has accepted no keyring', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-keyring-seed-'))
    try {
      const signer = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
      const keyring = await signAuthorizedSenderKeyring(
        {
          keyringVersion: 1,
          workspaceId: CP_WORKSPACE,
          revision: 3,
          issuedAt: '2026-12-08T09:00:00.000Z',
          primaryDeviceId: NODE_REF,
          primarySigningKeyId: signer.keyId,
          entries: [],
        },
        signer
      )
      const head = await keyringHead(keyring)
      const paired = { ...pairing, relay: { ...pairing.relay, keyringHead: head } }
      const statePath = join(directory, 'relay', `${CP_WORKSPACE}.keyring.json`)
      // No pairing head: nothing to seed.
      expect(seedPairingKeyringHead(statePath, pairing)).toBe(false)
      expect(seedPairingKeyringHead(statePath, paired)).toBe(true)
      expect(JSON.parse(readFileSync(keyringHeadPath(statePath), 'utf8'))).toEqual(head)
      // A head already kept is never replaced by the pairing's.
      expect(seedPairingKeyringHead(statePath, paired)).toBe(false)
      // Nor is one seeded beside a keyring this machine kept.
      const kept = join(directory, 'kept.keyring.json')
      writeFileSync(kept, '{}')
      expect(seedPairingKeyringHead(kept, paired)).toBe(false)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
