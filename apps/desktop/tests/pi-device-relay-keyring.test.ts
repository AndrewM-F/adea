import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyId,
  verifyAuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import { publishPrimaryRelayKeyring } from '../shell/src/pi-device/relay-keyring'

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
  serviceTrust: { issuer: 'https://octy.ink/control-plane', keyId: 'k', publicKey: 'A'.repeat(43) },
  relay: {
    principalId: 'user:user-1',
    primaryDeviceId: NODE_REF,
    primarySigningPublicKey: identity.signingPublicKey,
  },
}

function cloud(status = 200) {
  const sent: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    sent.push({ url, init })
    return Response.json(status === 202 ? { delivered: false } : {}, { status })
  }) as unknown as typeof fetch
  return { sent, fetchImpl }
}

async function publish(
  statePath: string,
  overrides: Partial<Parameters<typeof publishPrimaryRelayKeyring>[0]> = {}
) {
  return publishPrimaryRelayKeyring({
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

describe('primary device sender keyring', () => {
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
      expect(keyring.revision).toBe(1)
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
      ).toBe('not_primary')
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
