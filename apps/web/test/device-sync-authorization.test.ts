import { describe, expect, test } from 'bun:test'
import {
  generateRelaySigningKeyPair,
  signAuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { signSyncRequest } from '@adea-ai/runtime-gateway-protocol/device-sync'
import { authorizeSyncRequest, SYNC_ACTIONS } from '../src/server/device-sync-authorization'

const workspaceId = `wsp_${'0'.repeat(26)}`
const deviceId = `rnr_${'2'.repeat(26)}`
const principalId = 'user:alice'
const issuedAt = '2026-10-31T12:00:00.000Z'
const now = new Date('2026-10-31T12:00:30.000Z')
const path = '/api/v1/workspaces/00000000-0000-4000-8000-000000000000/sync/uploads'
const objectId = `sob_${'a'.repeat(32)}`
const sha = `sha256:${'b'.repeat(64)}`

async function world(options: { readonly revokedAt?: string; readonly member?: string } = {}) {
  const machine = await generateRelaySigningKeyPair('device')
  const session = await generateRelaySigningKeyPair('session')
  const stranger = await generateRelaySigningKeyPair('session')
  const keyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId,
      revision: 2,
      issuedAt,
      primaryDeviceId: deviceId,
      primarySigningKeyId: machine.keyId,
      entries: [
        {
          senderKeyId: machine.keyId,
          kind: 'device',
          principalId,
          deviceId,
          signingPublicKey: machine.publicKey,
          approvedAt: issuedAt,
        },
        {
          senderKeyId: session.keyId,
          kind: 'session',
          principalId: options.member ?? principalId,
          signingPublicKey: session.publicKey,
          approvedAt: issuedAt,
          ...(options.revokedAt ? { revokedAt: options.revokedAt } : {}),
        },
      ],
    },
    machine
  )
  const primary = {
    primaryDeviceId: deviceId,
    primarySigningPublicKey: machine.publicKey,
  }
  return { machine, session, stranger, keyring, primary }
}

async function request(
  setup: Awaited<ReturnType<typeof world>>,
  action: string,
  payload: unknown,
  overrides: Partial<Parameters<typeof authorizeSyncRequest>[0]> & {
    readonly signer?: Awaited<ReturnType<typeof generateRelaySigningKeyPair>>
    readonly signedPath?: string
  } = {}
) {
  const body = new TextEncoder().encode(JSON.stringify(payload))
  const header = await signSyncRequest({
    key: overrides.signer ?? setup.session,
    method: 'POST',
    path: overrides.signedPath ?? path,
    body,
    now,
  })
  return authorizeSyncRequest({
    action: SYNC_ACTIONS[action]!,
    method: 'POST',
    path,
    header,
    body,
    keyring: setup.keyring,
    primary: setup.primary,
    workspaceId,
    principalId,
    now,
    ...overrides,
  })
}

const upload = { objectId, size: 600, ciphertextSha256: sha }

describe('device sync request authorization', () => {
  test('names the signer as the upload author', async () => {
    const setup = await world()
    const result = await request(setup, 'uploads', upload)
    expect(result).toEqual({
      author: expect.objectContaining({ senderKeyId: setup.session.keyId }),
      payload: { ...upload, authorKeyId: setup.session.keyId },
    })
  })

  test('refuses without a verified keyring', async () => {
    const setup = await world()
    expect(await request(setup, 'uploads', upload, { primary: null })).toEqual({
      status: 409,
      code: 'SYNC_KEYRING_UNAVAILABLE',
    })
    const other = await world()
    expect(await request(setup, 'uploads', upload, { primary: other.primary })).toEqual({
      status: 409,
      code: 'SYNC_KEYRING_UNAVAILABLE',
    })
  })

  test('refuses a key outside the keyring, a revoked key and a moved request', async () => {
    const setup = await world()
    expect(await request(setup, 'uploads', upload, { signer: setup.stranger })).toMatchObject({
      status: 401,
    })
    expect(
      await request(setup, 'uploads', upload, {
        signedPath: path.replace('uploads', 'commits'),
      })
    ).toEqual({ status: 401, code: 'SYNC_SIGNATURE_INVALID' })
    const revoked = await world({ revokedAt: issuedAt })
    expect(await request(revoked, 'uploads', upload)).toMatchObject({
      status: 401,
    })
    expect(await request(setup, 'uploads', upload, { header: 'not-a-signature' })).toEqual({
      status: 400,
      code: 'SYNC_REQUEST_INVALID',
    })
  })

  test("refuses another member's key under this sign-in", async () => {
    const setup = await world({ member: 'user:bob' })
    expect(await request(setup, 'uploads', upload)).toEqual({
      status: 403,
      code: 'SYNC_AUTHOR_MISMATCH',
    })
  })

  test('refuses an append whose entries name another author', async () => {
    const setup = await world()
    const entry = {
      entryId: `sen_${'e'.repeat(32)}`,
      authorKeyId: setup.machine.keyId,
      objectIds: [objectId],
      ckv: 1,
      nonce: 'AAAAAAAAAAAAAAAA',
      ciphertext: 'Y2lwaGVy',
      signature: 'S'.repeat(86),
    }
    expect(await request(setup, 'append', { entries: [entry] })).toEqual({
      status: 403,
      code: 'SYNC_AUTHOR_MISMATCH',
    })
    const own = { ...entry, authorKeyId: setup.session.keyId }
    expect(await request(setup, 'append', { entries: [own] })).toMatchObject({
      payload: { entries: [own] },
    })
  })

  test('refuses a body its action does not accept', async () => {
    const setup = await world()
    expect(await request(setup, 'usage', { afterSeq: 0 })).toEqual({
      status: 400,
      code: 'SYNC_REQUEST_INVALID',
    })
    expect(await request(setup, 'usage', {})).toMatchObject({ payload: {} })
    expect(await request(setup, 'uploads', { ...upload, authorKeyId: 'x' })).toEqual({
      status: 400,
      code: 'SYNC_REQUEST_INVALID',
    })
  })
})
