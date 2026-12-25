import { describe, expect, test } from 'bun:test'
import {
  generateRelaySigningKeyPair,
  signAuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { signSyncRequest } from '@adea-ai/runtime-gateway-protocol/device-sync'
import {
  authorizeSyncRequest,
  SYNC_ACTIONS,
  syncReaderKeyIdOnLog,
} from '../src/server/device-sync-authorization'

const workspaceId = `wsp_${'0'.repeat(26)}`
const deviceId = `rnr_${'2'.repeat(26)}`
const principalId = 'user:alice'
const issuedAt = '2026-10-31T12:00:00.000Z'
const now = new Date('2026-10-31T12:00:30.000Z')
const path = '/api/v1/workspaces/00000000-0000-4000-8000-000000000000/sync/uploads'
const objectId = `sob_${'a'.repeat(32)}`
const sha = `sha256:${'b'.repeat(64)}`

type World = Readonly<{
  machine: Awaited<ReturnType<typeof generateRelaySigningKeyPair>>
  session: Awaited<ReturnType<typeof generateRelaySigningKeyPair>>
  stranger: Awaited<ReturnType<typeof generateRelaySigningKeyPair>>
  keyring: Awaited<ReturnType<typeof signAuthorizedSenderKeyring>>
  primary: Readonly<{ primaryDeviceId: string; primarySigningPublicKey: string }>
}>

async function world(
  options: {
    readonly revokedAt?: string
    readonly member?: string
    readonly workspace?: string
    readonly revision?: number
    /** Reuse these keys, as the primary device does when it signs a new keyring revision. */
    readonly keys?: Pick<World, 'machine' | 'session' | 'stranger'>
  } = {}
): Promise<World> {
  const machine = options.keys?.machine ?? (await generateRelaySigningKeyPair('device'))
  const session = options.keys?.session ?? (await generateRelaySigningKeyPair('session'))
  const stranger = options.keys?.stranger ?? (await generateRelaySigningKeyPair('session'))
  const keyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId: options.workspace ?? workspaceId,
      revision: options.revision ?? 2,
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
  setup: World,
  action: string,
  payload: unknown,
  overrides: Partial<Parameters<typeof authorizeSyncRequest>[0]> & {
    readonly signer?: Awaited<ReturnType<typeof generateRelaySigningKeyPair>>
    readonly signedPath?: string
    readonly signedAt?: Date
  } = {}
) {
  const { signer, signedPath, signedAt, ...rest } = overrides
  const body = new TextEncoder().encode(JSON.stringify(payload))
  const header = await signSyncRequest({
    key: signer ?? setup.session,
    method: 'POST',
    path: signedPath ?? path,
    body,
    now: signedAt ?? now,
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
    ...rest,
  })
}

const upload = { objectId, size: 600, ciphertextSha256: sha }

/** `now` shifted by `ms`. */
const at = (ms: number) => new Date(now.getTime() + ms)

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
    expect(await request(revoked, 'uploads', upload)).toEqual({
      status: 403,
      code: 'SYNC_AUTHOR_REVOKED',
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

  test('only the primary registers a checkpoint (403 SYNC_AUTHOR_NOT_PRIMARY otherwise)', async () => {
    const setup = await world()
    const body = { entryId: `sen_${'e'.repeat(32)}`, throughSeq: 7, prevEntryId: null }
    expect(await request(setup, 'register', body)).toEqual({
      status: 403,
      code: 'SYNC_AUTHOR_NOT_PRIMARY',
    })
    expect(await request(setup, 'register', body, { signer: setup.machine })).toMatchObject({
      payload: { ...body, authorKeyId: setup.machine.keyId },
    })
    // A stranger is refused as unknown before primaryness is even asked.
    expect(await request(setup, 'register', body, { signer: setup.stranger })).toMatchObject({
      status: 401,
    })
    expect(
      await request(setup, 'register', { ...body, throughSeq: -1 }, { signer: setup.machine })
    ).toEqual({ status: 400, code: 'SYNC_REQUEST_INVALID' })
  })

  test('only a manager deletes the copy, and asks for nothing else with it', async () => {
    const setup = await world()
    expect(await request(setup, 'erase', {})).toEqual({
      status: 403,
      code: 'SYNC_AUTHOR_NOT_PRIMARY',
    })
    const erased = await request(setup, 'erase', {}, { signer: setup.machine })
    expect(erased).toMatchObject({ author: { senderKeyId: setup.machine.keyId } })
    expect((erased as { payload: unknown }).payload).toEqual({})
    expect(
      await request(setup, 'erase', { workspaceId: 'other' }, { signer: setup.machine })
    ).toEqual({ status: 400, code: 'SYNC_REQUEST_INVALID' })
  })

  test('names the reader on checkpoint and ack, and on log/read only when enabled', async () => {
    const setup = await world()
    const reader = setup.session.keyId
    expect(await request(setup, 'checkpoint', {})).toMatchObject({
      payload: { readerKeyId: reader },
    })
    expect(await request(setup, 'checkpoint', { readerKeyId: reader })).toEqual({
      status: 400,
      code: 'SYNC_REQUEST_INVALID',
    })
    expect(await request(setup, 'ack', { appliedSeq: 3 })).toMatchObject({
      payload: { appliedSeq: 3, readerKeyId: reader },
    })
    // The client never names a reader itself: the worker names the verified signer.
    expect(await request(setup, 'ack', { appliedSeq: 3, readerKeyId: reader })).toEqual({
      status: 400,
      code: 'SYNC_REQUEST_INVALID',
    })
    const plain = await request(setup, 'log', { afterSeq: 0 })
    expect(plain).toMatchObject({ payload: { afterSeq: 0 } })
    expect((plain as { payload: object }).payload).not.toHaveProperty('readerKeyId')
    expect(await request(setup, 'log', { afterSeq: 0 }, { readerKeyIdOnLog: true })).toMatchObject({
      payload: { afterSeq: 0, readerKeyId: reader },
    })
    expect(syncReaderKeyIdOnLog({})).toBe(false)
    expect(syncReaderKeyIdOnLog({ DEVICE_SYNC_READER_KEY_ID: 'enabled' })).toBe(true)
    expect(syncReaderKeyIdOnLog({ DEVICE_SYNC_READER_KEY_ID: '1' })).toBe(false)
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

  test('a key the primary device revokes gets 403 on its very next request', async () => {
    const approved = await world()
    expect(await request(approved, 'log', { afterSeq: 0, limit: 10 })).toMatchObject({
      payload: { afterSeq: 0, limit: 10 },
    })
    // The next keyring revision, signed by the same primary device, revokes the session key.
    const revoked = await world({ keys: approved, revision: 3, revokedAt: now.toISOString() })
    for (const [action, payload] of [
      ['log', { afterSeq: 0, limit: 10 }],
      ['uploads', upload],
      ['usage', {}],
    ] as const)
      expect(await request(revoked, action, payload)).toEqual({
        status: 403,
        code: 'SYNC_AUTHOR_REVOKED',
      })
    // The machine key, still in the keyring, keeps working.
    expect(await request(revoked, 'usage', {}, { signer: revoked.machine })).toMatchObject({
      payload: {},
    })
  })

  test('a signature older or newer than five minutes is refused; the edge is accepted', async () => {
    const setup = await world()
    for (const skew of [-301_000, 301_000, -3_600_000])
      expect(await request(setup, 'uploads', upload, { signedAt: at(skew) })).toEqual({
        status: 401,
        code: 'SYNC_REQUEST_EXPIRED',
      })
    for (const skew of [-300_000, 300_000])
      expect(await request(setup, 'uploads', upload, { signedAt: at(skew) })).toMatchObject({
        payload: upload,
      })
  })

  test('a foreign workspace: its keyring, its keys and its scope are refused here', async () => {
    const setup = await world()
    const foreignWorkspace = `wsp_${'9'.repeat(26)}`
    const foreign = await world({ workspace: foreignWorkspace })
    // This workspace's keyring presented for another workspace does not verify.
    expect(await request(setup, 'uploads', upload, { workspaceId: foreignWorkspace })).toEqual({
      status: 409,
      code: 'SYNC_KEYRING_UNAVAILABLE',
    })
    // Another workspace's keyring cannot stand in for this one's, even under its own primary.
    expect(await request(foreign, 'uploads', upload, { primary: foreign.primary })).toEqual({
      status: 409,
      code: 'SYNC_KEYRING_UNAVAILABLE',
    })
    // A key approved in another workspace is unknown in this one.
    expect(await request(setup, 'uploads', upload, { signer: foreign.session })).toEqual({
      status: 401,
      code: 'SYNC_AUTHOR_UNKNOWN',
    })
  })

  test('no body field reaches a log line or a refusal on any path', async () => {
    const canary = 'canary-7f3a'
    const objectCanary = `sob_${'c'.repeat(32)}`
    const sealed = Buffer.from(`${canary}-sealed`).toString('base64url')
    const lines: string[] = []
    const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const
    const saved = methods.map((method) => console[method])
    for (const method of methods)
      console[method] = (...args: unknown[]) => {
        lines.push(
          args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')
        )
      }
    const answers: unknown[] = []
    try {
      const setup = await world()
      const revoked = await world({ revokedAt: issuedAt })
      const entry = {
        entryId: `sen_${'e'.repeat(32)}`,
        authorKeyId: setup.session.keyId,
        objectIds: [objectCanary],
        ckv: 1,
        nonce: 'AAAAAAAAAAAAAAAA',
        ciphertext: sealed,
        signature: 'S'.repeat(86),
      }
      const bodies = [
        ['append', { entries: [entry] }],
        ['append', { entries: [{ ...entry, authorKeyId: setup.machine.keyId }] }],
        ['append', { entries: [{ ...entry, path: `${canary}/secret.txt` }] }],
        ['uploads', { objectId: objectCanary, size: 600, ciphertextSha256: sha, name: canary }],
      ] as const
      for (const [action, payload] of bodies) {
        answers.push(await request(setup, action, payload))
        answers.push(await request(revoked, action, payload))
        answers.push(await request(setup, action, payload, { signer: setup.stranger }))
        answers.push(await request(setup, action, payload, { primary: null }))
        answers.push(
          await request(setup, action, payload, { signedAt: new Date(now.getTime() - 900_000) })
        )
      }
    } finally {
      methods.forEach((method, index) => {
        console[method] = saved[index]!
      })
    }
    expect(lines.join('\n')).not.toContain(canary)
    expect(lines.join('\n')).not.toContain(objectCanary)
    expect(lines.join('\n')).not.toContain(sealed)
    // A refusal carries only a status and a code; only an accepted request carries its payload.
    for (const answer of answers) {
      const value = answer as Record<string, unknown>
      if ('payload' in value) continue
      expect(Object.keys(value).toSorted()).toEqual(['code', 'status'])
      expect(JSON.stringify(value)).not.toContain(canary)
    }
  })
})
