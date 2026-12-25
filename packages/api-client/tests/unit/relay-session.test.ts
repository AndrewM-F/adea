import { expect, test } from 'bun:test'
import {
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  InMemoryRelayReplayStore,
  openAuthenticatedRelayCommand,
  sealAuthenticatedRelayResult,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKey,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  piRelayEncryptionKeySigningInput,
  piRelayKeyFingerprint,
} from '@adea-ai/types/pi-device-relay'
import { ApiClientError } from '../../src/client/errors'
import { createRelayDeviceFetch, RelayDeviceError } from '../../src/relay-device-fetch'
import {
  createRelaySession,
  KEPT_KEYRING_MS,
  RelaySessionError,
  type RelaySessionRecord,
  type RelaySessionStore,
} from '../../src/relay-session'

const adeaWorkspaceId = '6f1c2b8e-1d2a-4c3b-9a8d-7e6f5a4b3c2d'
const workspaceId = `wsp_${'0'.repeat(26)}`
const deviceId = `rnr_${'2'.repeat(26)}`
const principalId = 'user:alice'
const approvedAt = '2026-10-30T12:00:00.000Z'
const now = () => new Date('2026-10-30T12:01:00.000Z')
/** A page opened after the machine answered a kept command. */
const later = () => new Date('2026-10-30T12:09:30.000Z')

function memoryStore(): RelaySessionStore & { record?: RelaySessionRecord } {
  const store: RelaySessionStore & { record?: RelaySessionRecord } = {
    load: async () => store.record,
    save: async (record) => {
      store.record = record
    },
  }
  return store
}

/** The workspace's primary device: it signs keyrings, and it is also the machine that runs work. */
async function primaryDevice() {
  const signing = await generateRelaySigningKeyPair('device')
  const encryption = await generateRelayEncryptionKeyPair()
  const self: AuthorizedSenderKey = {
    senderKeyId: signing.keyId,
    kind: 'device',
    principalId,
    deviceId,
    signingPublicKey: signing.publicKey,
    encryptionKeyId: encryption.keyId,
    encryptionPublicKey: encryption.publicKey,
    approvedAt,
  }
  return {
    signing,
    encryption,
    keyring: (revision: number, sessions: AuthorizedSenderKey[] = []) =>
      signAuthorizedSenderKeyring(
        {
          keyringVersion: 1,
          workspaceId,
          revision,
          issuedAt: approvedAt,
          primaryDeviceId: deviceId,
          primarySigningKeyId: signing.keyId,
          entries: [self, ...sessions],
        },
        signing
      ),
  }
}

function adea() {
  const state: { keyring: unknown; asked: unknown[] } = { keyring: null, asked: [] }
  const request = async <T>(path: string, init: RequestInit): Promise<T> => {
    if (path === `/v1/workspaces/${adeaWorkspaceId}/relay/keyring` && init.method === 'GET')
      return { keyring: state.keyring } as T
    if (
      path === `/v1/workspaces/${adeaWorkspaceId}/relay/session-approvals` &&
      init.method === 'POST'
    ) {
      state.asked.push(JSON.parse(String(init.body)))
      return { requestId: 'a'.repeat(32) } as T
    }
    throw new Error(`unexpected ${init.method} ${path}`)
  }
  return { state, request }
}

const sessionEntry = (keyId: string, publicKey: string, extra: Partial<AuthorizedSenderKey> = {}) =>
  ({
    senderKeyId: keyId,
    kind: 'session',
    principalId,
    signingPublicKey: publicKey,
    approvedAt,
    ...extra,
  }) as AuthorizedSenderKey

test('a session is approved once its person compares both fingerprints, then seals end to end', async () => {
  const primary = await primaryDevice()
  const server = adea()
  const store = memoryStore()
  const session = createRelaySession({
    request: server.request,
    workspaceId: adeaWorkspaceId,
    store,
    now,
  })
  const identity = await session.identity()
  expect(identity.fingerprint).toBe(await piRelayKeyFingerprint(identity.publicKey))
  // The key is created once and kept.
  expect((await session.identity()).keyId).toBe(identity.keyId)

  await session.requestApproval('Laptop browser')
  expect(server.state.asked).toEqual([
    {
      label: 'Laptop browser',
      signingPublicKey: identity.publicKey,
      encryptionPublicKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      encryptionKeySignature: expect.stringMatching(/^[A-Za-z0-9_-]{86}$/),
    },
  ])
  // The signing key the person compares vouches for the encryption key.
  const [asked0] = server.state.asked as {
    signingPublicKey: string
    encryptionPublicKey: string
    encryptionKeySignature: string
  }[]
  const vouching = await crypto.subtle.importKey(
    'raw',
    Uint8Array.from(Buffer.from(asked0!.signingPublicKey, 'base64url')),
    { name: 'Ed25519' },
    false,
    ['verify']
  )
  expect(
    await crypto.subtle.verify(
      'Ed25519',
      vouching,
      Uint8Array.from(Buffer.from(asked0!.encryptionKeySignature, 'base64url')),
      piRelayEncryptionKeySigningInput(asked0!.signingPublicKey, asked0!.encryptionPublicKey)
    )
  ).toBe(true)
  expect(await session.approval()).toEqual({ state: 'pending' })
  // A keyring without this session's key leaves it pending.
  server.state.keyring = await primary.keyring(1)
  expect(await session.approval()).toEqual({ state: 'pending' })

  // The primary device approved it: the person must now compare the primary device's fingerprint.
  server.state.keyring = await primary.keyring(2, [
    sessionEntry(identity.keyId, identity.publicKey),
  ])
  const asked = await session.approval()
  expect(asked.state).toBe('confirm_primary')
  if (asked.state !== 'confirm_primary') throw new Error('unreachable')
  expect(asked.primaryFingerprint).toBe(await piRelayKeyFingerprint(primary.signing.publicKey))
  await session.trustPrimary(asked.keyring)
  const approved = await session.approval()
  expect(approved.state).toBe('approved')
  if (approved.state !== 'approved') throw new Error('unreachable')

  // A sealed command opens only on the target machine, and only this command can open its answer.
  const sealed = await session.sealCommand({
    keyring: approved.keyring,
    targetDeviceId: deviceId,
    commandId: 'cmd_1',
    payloadType: 'device_request',
    payloadSchemaVersion: 1,
    plaintext: new TextEncoder().encode('{"prompt":"hello"}'),
  })
  expect(JSON.stringify(sealed.envelope)).not.toContain('hello')
  const opened = await openAuthenticatedRelayCommand({
    envelope: sealed.envelope,
    deviceId,
    workspaceId,
    keyring: approved.keyring,
    recipient: primary.encryption,
    replay: new InMemoryRelayReplayStore(),
    now: now(),
  })
  expect(new TextDecoder().decode(opened.plaintext)).toBe('{"prompt":"hello"}')
  const result = await sealAuthenticatedRelayResult({
    command: opened.header,
    payloadType: 'device_response',
    payloadSchemaVersion: 1,
    plaintext: new TextEncoder().encode('{"ok":true}'),
    device: { keyId: primary.signing.keyId, principalId, privateKey: primary.signing.privateKey },
    issuedAt: now().toISOString(),
    expiresAt: new Date(now().getTime() + 60_000).toISOString(),
  })
  expect(new TextDecoder().decode(await sealed.open(result))).toBe('{"ok":true}')
})

test('after pinning, a session refuses another primary device, an older keyring and a revoked key', async () => {
  const primary = await primaryDevice()
  const server = adea()
  const store = memoryStore()
  const session = createRelaySession({
    request: server.request,
    workspaceId: adeaWorkspaceId,
    store,
    now,
  })
  const identity = await session.identity()
  const entry = sessionEntry(identity.keyId, identity.publicKey)
  server.state.keyring = await primary.keyring(3, [entry])
  const asked = await session.approval()
  if (asked.state !== 'confirm_primary') throw new Error('unreachable')
  // No code to show before a person confirmed one.
  expect(await session.workspaceCode()).toBeNull()
  await session.trustPrimary(asked.keyring)
  expect(await session.workspaceCode()).toBe(asked.primaryFingerprint)
  expect(store.record?.primary?.revision).toBe(3)

  // Adea hands over a keyring signed by a device it controls: refused, never re-pinned.
  const impostor = await primaryDevice()
  server.state.keyring = await impostor.keyring(4, [entry])
  await expect(session.approval()).rejects.toThrow(new RelaySessionError('RELAY_PRIMARY_CHANGED'))
  await expect(session.trustPrimary(await impostor.keyring(4, [entry]))).rejects.toThrow(
    'RELAY_PRIMARY_CHANGED'
  )
  // An older keyring from the right device is refused too.
  server.state.keyring = await primary.keyring(2, [entry])
  await expect(session.approval()).rejects.toThrow('RELAY_PRIMARY_CHANGED')

  // Revoked: no state but revoked, and nothing can be sealed.
  const revoked = await primary.keyring(5, [{ ...entry, revokedAt: approvedAt }])
  server.state.keyring = revoked
  expect(await session.approval()).toEqual({ state: 'revoked' })
  await expect(
    session.sealCommand({
      keyring: revoked,
      targetDeviceId: deviceId,
      commandId: 'cmd_2',
      payloadType: 'device_request',
      payloadSchemaVersion: 1,
      plaintext: new Uint8Array(),
    })
  ).rejects.toThrow('RELAY_SESSION_NOT_APPROVED')
})

test('a removed browser asks with a new key, and works again only once someone approves it', async () => {
  const primary = await primaryDevice()
  const server = adea()
  const store = memoryStore()
  const session = createRelaySession({
    request: server.request,
    workspaceId: adeaWorkspaceId,
    store,
    now,
  })
  const first = await session.identity()
  const entry = sessionEntry(first.keyId, first.publicKey)
  server.state.keyring = await primary.keyring(2, [entry])
  const asked = await session.approval()
  if (asked.state !== 'confirm_primary') throw new Error('unreachable')
  await session.trustPrimary(asked.keyring)

  // Asking while approved keeps the key.
  await session.requestApproval('Laptop browser')
  expect((await session.identity()).keyId).toBe(first.keyId)

  const removed = { ...entry, revokedAt: approvedAt }
  server.state.keyring = await primary.keyring(3, [removed])
  expect(await session.approval()).toEqual({ state: 'revoked' })
  expect((await session.identity()).keyId).toBe(first.keyId)
  await session.requestApproval('Laptop browser')
  const second = await session.identity()
  expect(second.keyId).not.toBe(first.keyId)
  expect(server.state.asked.at(-1)).toMatchObject({ signingPublicKey: second.publicKey })
  expect((await session.approval()).state).toBe('pending')
  // The workspace key stays pinned, so another device cannot take its place on the way back.
  expect(store.record?.primary?.revision).toBe(3)

  server.state.keyring = await primary.keyring(4, [
    removed,
    sessionEntry(second.keyId, second.publicKey),
  ])
  expect((await session.approval()).state).toBe('approved')
})

test('the SDK fetch reaches the machine sealed, and only its own answer comes back', async () => {
  const primary = await primaryDevice()
  const server = adea()
  const session = createRelaySession({
    request: server.request,
    workspaceId: adeaWorkspaceId,
    store: memoryStore(),
    now,
  })
  const identity = await session.identity()
  server.state.keyring = await primary.keyring(2, [
    sessionEntry(identity.keyId, identity.publicKey),
  ])
  const asked = await session.approval()
  if (asked.state !== 'confirm_primary') throw new Error('unreachable')
  await session.trustPrimary(asked.keyring)
  const replay = new InMemoryRelayReplayStore()
  const seen: unknown[] = []
  let online = true
  const relayFetch = createRelayDeviceFetch({
    session,
    keyring: asked.keyring && (() => asked.keyring),
    workspaceId: adeaWorkspaceId,
    runtimeNodeId: 'node-1',
    deviceId,
    post: async (path, envelope) => {
      expect(path).toBe(`/v1/workspaces/${adeaWorkspaceId}/runtime-nodes/node-1/relay`)
      // Adea sees only the opaque envelope.
      expect(JSON.stringify(envelope)).not.toContain('prepare')
      if (!online) return Response.json({ code: 'RELAY_DEVICE_OFFLINE' }, { status: 409 })
      const opened = await openAuthenticatedRelayCommand({
        envelope,
        deviceId,
        workspaceId,
        keyring: asked.keyring,
        recipient: primary.encryption,
        replay,
        now: now(),
      })
      const request = JSON.parse(new TextDecoder().decode(opened.plaintext))
      seen.push(request)
      return Response.json(
        await sealAuthenticatedRelayResult({
          command: opened.header,
          payloadType: 'device_response',
          payloadSchemaVersion: 1,
          plaintext: new TextEncoder().encode(
            JSON.stringify({ status: 201, body: { ok: true, path: request.path } })
          ),
          device: {
            keyId: primary.signing.keyId,
            principalId,
            privateKey: primary.signing.privateKey,
          },
          issuedAt: now().toISOString(),
          expiresAt: new Date(now().getTime() + 60_000).toISOString(),
        })
      )
    },
  })
  const response = await relayFetch(
    'https://device.invalid/v3/pi-durable/lead-dispatches/prepare',
    {
      method: 'POST',
      body: JSON.stringify({ requestId: 'req_1' }),
    }
  )
  expect(response.status).toBe(201)
  expect(await response.json()).toEqual({
    ok: true,
    path: '/v3/pi-durable/lead-dispatches/prepare',
  })
  expect(seen).toEqual([
    {
      method: 'POST',
      path: '/v3/pi-durable/lead-dispatches/prepare',
      body: { requestId: 'req_1' },
    },
  ])
  // A path outside the device surface is never sealed.
  await expect(relayFetch('https://device.invalid/admin', { method: 'POST' })).rejects.toThrow(
    'RELAY_REQUEST_INVALID'
  )
  // An offline machine is a typed error, not a response.
  online = false
  const offline = await relayFetch('https://device.invalid/v1/device').catch((error) => error)
  expect(offline).toBeInstanceOf(RelayDeviceError)
  expect(offline).toMatchObject({ code: 'RELAY_DEVICE_OFFLINE', status: 409 })
})

test('a kept command opens after a reload, holds nothing readable, and opens under its own id only', async () => {
  const primary = await primaryDevice()
  const server = adea()
  const store = memoryStore()
  const first = createRelaySession({
    request: server.request,
    workspaceId: adeaWorkspaceId,
    store,
    now,
  })
  const identity = await first.identity()
  server.state.keyring = await primary.keyring(2, [
    sessionEntry(identity.keyId, identity.publicKey),
  ])
  const asked = await first.approval()
  if (asked.state !== 'confirm_primary') throw new Error('unreachable')
  await first.trustPrimary(asked.keyring)
  const sealed = await first.sealCommand({
    keyring: asked.keyring,
    targetDeviceId: deviceId,
    commandId: 'cmd_kept_00000001',
    payloadType: 'device_request',
    payloadSchemaVersion: 1,
    plaintext: new TextEncoder().encode('{"prompt":"hello"}'),
    lifetimeMs: 15 * 60_000,
  })
  const record = await sealed.keep({ requestId: 'req_1' })
  // Only ciphertext: no prompt, no context, and no return key in the clear.
  const stored = JSON.stringify(record)
  expect(stored).not.toContain('hello')
  expect(stored).not.toContain('req_1')
  expect(stored).not.toContain(store.record!.encryption.privateKey)

  const opened = await openAuthenticatedRelayCommand({
    envelope: sealed.envelope,
    deviceId,
    workspaceId,
    keyring: asked.keyring,
    recipient: primary.encryption,
    replay: new InMemoryRelayReplayStore(),
    now: now(),
  })
  const answeredAt = '2026-10-30T12:09:00.000Z'
  const result = await sealAuthenticatedRelayResult({
    command: opened.header,
    payloadType: 'device_response',
    payloadSchemaVersion: 1,
    plaintext: new TextEncoder().encode('{"ok":true}'),
    device: { keyId: primary.signing.keyId, principalId, privateKey: primary.signing.privateKey },
    issuedAt: answeredAt,
    expiresAt: new Date(Date.parse(answeredAt) + 60_000).toISOString(),
  })

  // A new page: a new session over the same stored record opens the kept answer.
  const reloaded = createRelaySession({
    request: server.request,
    workspaceId: adeaWorkspaceId,
    store,
    now: later,
  })
  const answer = await reloaded.openKept(record, result)
  expect(new TextDecoder().decode(answer.plaintext)).toBe('{"ok":true}')
  expect(answer.answeredAt).toBe(answeredAt)
  expect(answer.context).toEqual({ requestId: 'req_1' })

  // Without the newest keyring nothing is said about the answer: it opens at the next read.
  const cutOff = createRelaySession({
    request: async () => {
      throw new TypeError('Failed to fetch')
    },
    workspaceId: adeaWorkspaceId,
    store,
    now: later,
  })
  await expect(cutOff.openKept(record, result)).rejects.toMatchObject({
    code: 'RELAY_KEYRING_UNAVAILABLE',
  })

  // A refusal of the keyring is an answer: the same read would only be refused again.
  const refused = new ApiClientError('Forbidden', 403)
  const shutOut = createRelaySession({
    request: async () => {
      throw refused
    },
    workspaceId: adeaWorkspaceId,
    store,
    now: later,
  })
  await expect(shutOut.openKept(record, result)).rejects.toBe(refused)

  // The wrapped key is bound to its command id, and to this session's key.
  await expect(
    reloaded.openKept(
      { ...record, envelope: { ...record.envelope, commandId: 'cmd_kept_00000002' } },
      result
    )
  ).rejects.toThrow()
  // Another session, even trusting the same primary device, cannot unwrap it.
  const stranger = memoryStore()
  const fresh = createRelaySession({
    request: server.request,
    workspaceId: adeaWorkspaceId,
    store: stranger,
    now,
  })
  await fresh.identity()
  stranger.record = { ...stranger.record!, primary: store.record!.primary }
  await expect(fresh.openKept(record, result)).rejects.toThrow()
})

test('a session offers its own signing key for requests it signs outside the relay', async () => {
  const session = createRelaySession({
    request: async () => {
      throw new Error('no request expected')
    },
    workspaceId: adeaWorkspaceId,
    store: memoryStore(),
    now,
  })
  const identity = await session.identity()
  const key = await session.signingKey()
  expect(key.keyId).toBe(identity.keyId)
  expect(key.publicKey).toBe(identity.publicKey)
  // The private half is a non-extractable CryptoKey: signing works, export does not.
  expect(key.privateKey.extractable).toBe(false)
  expect(key.privateKey.usages).toContain('sign')
})

test('first calls that race make one session key, not one each', async () => {
  const server = adea()
  const store = memoryStore()
  let saves = 0
  const counted: RelaySessionStore = {
    load: store.load,
    save: async (record) => {
      saves += 1
      await store.save(record)
    },
  }
  const session = createRelaySession({
    request: server.request,
    workspaceId: adeaWorkspaceId,
    store: counted,
    now,
  })
  const [first, second, third] = await Promise.all([
    session.identity(),
    session.identity(),
    session.identity(),
  ])
  expect(second.keyId).toBe(first.keyId)
  expect(third.keyId).toBe(first.keyId)
  expect(saves).toBe(1)
  expect(store.record?.key.keyId).toBe(first.keyId)
})

test('a keyring read in a batch is verified exactly as the keyring route read is, without a request', async () => {
  const primary = await primaryDevice()
  const server = adea()
  let keyringReads = 0
  const session = createRelaySession({
    request: async <T>(path: string, init: RequestInit) => {
      if (path.endsWith('/relay/keyring')) keyringReads += 1
      return server.request<T>(path, init)
    },
    workspaceId: adeaWorkspaceId,
    store: memoryStore(),
    now,
  })
  const identity = await session.identity()
  const entry = sessionEntry(identity.keyId, identity.publicKey)
  expect(await session.approvalOf(null)).toEqual({ state: 'pending' })
  const first = await primary.keyring(3, [entry])
  const asked = await session.approvalOf(first)
  if (asked.state !== 'confirm_primary') throw new Error('unreachable')
  await session.trustPrimary(asked.keyring)
  expect((await session.approvalOf(await primary.keyring(4, [entry]))).state).toBe('approved')
  // An impostor's keyring is refused from a batch as from the route.
  const impostor = await primaryDevice()
  await expect(session.approvalOf(await impostor.keyring(5, [entry]))).rejects.toThrow(
    'RELAY_PRIMARY_CHANGED'
  )
  expect(
    await session.approvalOf(await primary.keyring(6, [{ ...entry, revokedAt: approvedAt }]))
  ).toEqual({ state: 'revoked' })
  expect(keyringReads).toBe(0)
  server.state.keyring = await primary.keyring(7, [entry])
  expect((await session.approval()).state).toBe('approved')
  expect(keyringReads).toBe(1)
})

test('a session reuses the keyring it read for a minute, only from a server that guards it', async () => {
  const primary = await primaryDevice()
  const server = adea()
  let guarded: boolean | undefined
  let at = now().getTime()
  const session = createRelaySession({
    request: async <T>(path: string, init: RequestInit) =>
      ({
        ...(await server.request<Record<string, unknown>>(path, init)),
        ...(guarded ? { guarded } : {}),
      }) as T,
    workspaceId: adeaWorkspaceId,
    store: memoryStore(),
    now: () => new Date(at),
  })
  const identity = await session.identity()
  const entry = sessionEntry(identity.keyId, identity.publicKey)
  const revokedAt = new Date(at + 30_000).toISOString()
  server.state.keyring = await primary.keyring(3, [entry])
  expect(await session.keptKeyring()).toBeNull()
  const asked = await session.approval()
  if (asked.state !== 'confirm_primary') throw new Error('unreachable')
  await session.trustPrimary(asked.keyring)
  // An older server does not say it checks the revision, so nothing is reused.
  await session.approval()
  expect(await session.keptKeyring()).toBeNull()
  guarded = true
  await session.approval()
  expect((await session.keptKeyring())?.revision).toBe(3)
  at += KEPT_KEYRING_MS - 1
  expect((await session.keptKeyring())?.revision).toBe(3)
  at += 1
  expect(await session.keptKeyring()).toBeNull()
  // A session whose own approval ends while the keyring is kept stops using it at that moment.
  at = now().getTime()
  server.state.keyring = await primary.keyring(4, [{ ...entry, revokedAt }])
  await session.approval()
  expect((await session.keptKeyring())?.revision).toBe(4)
  at += 30_000
  expect(await session.keptKeyring()).toBeNull()
})

/** A guarding server's session that trusts `primary` at revision 3 and keeps that keyring. */
async function keepingRevisionThree() {
  const primary = await primaryDevice()
  const server = adea()
  const store = memoryStore()
  const open = () =>
    createRelaySession({
      request: async <T>(path: string, init: RequestInit) =>
        ({ ...(await server.request<Record<string, unknown>>(path, init)), guarded: true }) as T,
      workspaceId: adeaWorkspaceId,
      store,
      now,
    })
  const session = open()
  const identity = await session.identity()
  const entry = sessionEntry(identity.keyId, identity.publicKey)
  const publish = async (revision: number, by = primary) => {
    server.state.keyring = await by.keyring(revision, [entry])
    return server.state.keyring
  }
  await publish(3)
  const asked = await session.approval()
  if (asked.state !== 'confirm_primary') throw new Error('unreachable')
  await session.trustPrimary(asked.keyring)
  await session.approval()
  expect((await session.keptKeyring())?.revision).toBe(3)
  return { session, otherWindow: open(), publish }
}

for (const [who, advance] of [
  ['another window', (kept) => kept.otherWindow.approval()],
  // The machine picker reads the keyring in its own batch and hands it over.
  ['this window’s machine picker', async (kept, keyring) => kept.session.approvalOf(keyring)],
] as [
  string,
  (kept: Awaited<ReturnType<typeof keepingRevisionThree>>, keyring: unknown) => Promise<unknown>,
][])
  test(`a kept keyring older than the one ${who} has seen is dropped, and read again`, async () => {
    const kept = await keepingRevisionThree()
    await advance(kept, await kept.publish(4))
    expect(await kept.session.keptKeyring()).toBeNull()
    const read = await kept.session.approval()
    expect(read.state === 'approved' && read.keyring.revision).toBe(4)
    expect((await kept.session.keptKeyring())?.revision).toBe(4)
  })

test('dropping a kept keyring never lets a rolled back or foreign one in', async () => {
  const kept = await keepingRevisionThree()
  await kept.publish(4)
  await kept.otherWindow.approval()
  for (const serve of [() => kept.publish(3), async () => kept.publish(5, await primaryDevice())]) {
    await serve()
    expect(await kept.session.keptKeyring()).toBeNull()
    await expect(kept.session.approval()).rejects.toThrow('RELAY_PRIMARY_CHANGED')
    // The refused answer was the last one read; it is not kept either.
    expect(await kept.session.keptKeyring()).toBeNull()
  }
})
