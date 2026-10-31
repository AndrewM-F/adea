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
  verifyAuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import {
  answerRelaySessionApprovals,
  publishPrimaryRelayKeyring,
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

describe('primary device session approvals', () => {
  test('only its own member, confirmed by its person, is added in a new signed revision', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-approvals-'))
    try {
      const statePath = join(directory, `${CP_WORKSPACE}.keyring.json`)
      const browser = await generateRelaySigningKeyPair('session')
      const phone = await generateRelaySigningKeyPair('session')
      const stranger = await generateRelaySigningKeyPair('session')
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
      const sent: Array<{ url: string; method: string; body?: string }> = []
      const fetchImpl = (async (url: string, init: RequestInit) => {
        sent.push({ url, method: String(init.method), body: init.body as string | undefined })
        if (init.method === 'GET')
          return Response.json({
            approvals: [
              approval('d', 'user:user-1', swapped),
              approval('a', 'user:user-1', browserKeys),
              approval('b', 'user:user-1', phoneKeys),
              // Adea cannot slip in another member's key.
              approval('c', 'user:someone-else', strangerKeys),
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
          // The person approves the browser and declines the phone.
          confirm: async (prompt) => {
            prompts.push(prompt)
            return prompt.sessionFingerprint === (await piRelayKeyFingerprint(browser.publicKey))
          },
        })
      expect(await answer()).toEqual({ approved: 1, declined: 3 })
      // The person saw both fingerprints, and was never asked about another member.
      expect(prompts).toEqual([
        {
          label: 'Laptop browser',
          sessionFingerprint: await piRelayKeyFingerprint(browser.publicKey),
          deviceFingerprint: await piRelayKeyFingerprint(identity.signingPublicKey),
          requestedAt: '2026-10-30T21:59:00.000Z',
        },
        expect.objectContaining({
          sessionFingerprint: await piRelayKeyFingerprint(phone.publicKey),
        }),
      ])
      const keyId = await relaySigningKeyId('device', identity.signingPublicKey)
      const published = sent.find((call) => call.method === 'PUT')!
      const keyring = await verifyAuthorizedSenderKeyring({
        keyring: JSON.parse(published.body!),
        pinned: { primaryDeviceId: NODE_REF, keyId, publicKey: identity.signingPublicKey },
        workspaceId: CP_WORKSPACE,
      })
      expect(keyring.revision).toBe(2)
      expect(keyring.entries.map((entry) => [entry.kind, entry.principalId])).toEqual([
        ['device', 'user:user-1'],
        ['session', 'user:user-1'],
      ])
      expect(keyring.entries[1]!.signingPublicKey).toBe(browser.publicKey)
      // The content key is wrapped only to the encryption key the browser itself vouched for.
      expect(keyring.entries[1]!.encryptionPublicKey).toBe(browserKeys.encryptionPublicKey)
      expect(JSON.parse(readFileSync(statePath, 'utf8')).revision).toBe(2)
      // Every answered request is removed.
      expect(
        sent.filter((call) => call.method === 'DELETE').map((call) => call.url.slice(-32))
      ).toEqual(['d'.repeat(32), 'a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32)])

      // Asked again for a key already approved: no prompt, no new revision.
      prompts.length = 0
      sent.length = 0
      expect(await answer()).toEqual({ approved: 0, declined: 2 })
      expect(prompts.map((prompt) => prompt.sessionFingerprint)).toEqual([
        await piRelayKeyFingerprint(phone.publicKey),
      ])
      expect(sent.some((call) => call.method === 'PUT')).toBe(false)

      // Another machine answers nothing.
      expect(
        await answerRelaySessionApprovals({
          cloudOrigin: 'https://octy.ink',
          shellOrigin: 'http://127.0.0.1:4789',
          session: { sessionId: 'session-1', credential: 'desktop-credential' } as never,
          workspaceId: WORKSPACE,
          pairing: { ...pairing, runtimeNodeRefId: OTHER_NODE },
          identity,
          statePath,
          fetchImpl,
          confirm: async () => true,
        })
      ).toBe('not_primary')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
