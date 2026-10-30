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
import { piRelayKeyFingerprint } from '@adea-ai/types/pi-device-relay'
import {
  createRelaySession,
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
    if (path === `/workspaces/${adeaWorkspaceId}/relay/keyring` && init.method === 'GET')
      return { keyring: state.keyring } as T
    if (
      path === `/workspaces/${adeaWorkspaceId}/relay/session-approvals` &&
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
    { label: 'Laptop browser', signingPublicKey: identity.publicKey },
  ])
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
  await session.trustPrimary(asked.keyring)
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
