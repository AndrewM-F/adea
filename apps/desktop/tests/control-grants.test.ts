// Control grants (adea#313): the store a controlled machine keeps of who may control it, and the
// gate that refuses a command whose sender holds no live grant with full access.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  sealAuthenticatedRelayCommand,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  ASK_AGAIN_AFTER_MS,
  createAccountControlGate,
} from '../shell/src/pi-device/account-control-gate'
import { createControlGate, envelopeSender } from '../shell/src/pi-device/control-gate'
import {
  controlAccessFromScope,
  controlAccessScope,
  controlGrantsPath,
  ControlGrantStoreError,
  createControlGrantStore,
} from '../shell/src/pi-device/control-grants'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function store(now = () => new Date('2026-12-02T10:00:00.000Z')) {
  const dir = mkdtempSync(join(tmpdir(), 'adea-grants-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return createControlGrantStore({ path: controlGrantsPath(dir), now })
}

const peer = {
  peerId: 'key:spk_1',
  peerLabel: 'Laptop',
  workspaceId: 'ws',
  access: 'full' as const,
  direction: 'it-controls-this' as const,
  via: 'direct' as const,
}

describe('control grant store', () => {
  test('maps access to the keyring scopes and back', () => {
    expect(controlAccessScope('full')).toBe('commands')
    expect(controlAccessScope('view')).toBe('content')
    expect(controlAccessFromScope(undefined)).toBe('full')
    expect(controlAccessFromScope('content')).toBe('view')
  })

  test('grants, finds, revokes and keeps the revocation listed', () => {
    const grants = store()
    expect(grants.list()).toEqual([])
    const granted = grants.grant(peer)
    expect(granted).toMatchObject({ ...peer, grantedAt: '2026-12-02T10:00:00.000Z' })
    expect(grants.find('key:spk_1', 'ws')?.id).toBe(granted.id)
    // Another workspace's peer of the same id is a different peer.
    expect(grants.find('key:spk_1', 'other')).toBeUndefined()
    const revoked = grants.revoke(granted.id)
    expect(revoked.revokedAt).toBe('2026-12-02T10:00:00.000Z')
    expect(grants.find('key:spk_1', 'ws')?.revokedAt).toBeString()
    expect(grants.list()).toHaveLength(1)
    // A new approval on this machine grants the peer again, beside the revoked record.
    const again = grants.grant(peer)
    expect(grants.find('key:spk_1', 'ws')?.id).toBe(again.id)
    expect(grants.list()).toHaveLength(2)
    expect(grants.setDirection(again.id, 'both').direction).toBe('both')
    expect(grants.revokePeer('key:spk_1', 'ws')).toBe(1)
    expect(grants.revokePeer('key:spk_1', 'ws')).toBe(0)
    expect(() => grants.revoke('nope')).toThrow(ControlGrantStoreError)
  })

  test('carries existing peers in once per scope, never over a grant it already has', () => {
    const grants = store()
    const revoked = grants.grant({ ...peer, peerId: 'key:spk_gone' })
    grants.revoke(revoked.id)
    expect(
      grants.migrate('direct:ws', [
        peer,
        { ...peer, peerId: 'key:spk_gone' },
        { ...peer, peerId: 'key:spk_view', access: 'view' },
      ])
    ).toBe(2)
    expect(grants.migrated('direct:ws')).toBe(true)
    expect(grants.find('key:spk_1', 'ws')).toMatchObject({ migrated: true, access: 'full' })
    expect(grants.find('key:spk_view', 'ws')?.access).toBe('view')
    // The revoked peer stays revoked.
    expect(grants.find('key:spk_gone', 'ws')?.revokedAt).toBeString()
    // A second run carries nothing in, even a peer it never saw.
    expect(grants.migrate('direct:ws', [{ ...peer, peerId: 'key:spk_new' }])).toBe(0)
    expect(grants.find('key:spk_new', 'ws')).toBeUndefined()
  })

  test('a file that does not parse is refused, never replaced', () => {
    const grants = store()
    grants.grant(peer)
    writeFileSync(grants.path, '{"version":1,"grants":[{"id":"x"}],"migrated":[]}')
    expect(() => grants.list()).toThrow(ControlGrantStoreError)
    expect(() => grants.grant(peer)).toThrow(ControlGrantStoreError)
    writeFileSync(grants.path, 'not json')
    expect(() => grants.find('key:spk_1', 'ws')).toThrow(ControlGrantStoreError)
  })
})

describe('control gate', () => {
  async function keyring() {
    const own = await generateRelaySigningKeyPair('device')
    const full = await generateRelaySigningKeyPair('session')
    const view = await generateRelaySigningKeyPair('session')
    const fresh = await generateRelaySigningKeyPair('session')
    const entry = (keyId: string, publicKey: string, extra: Record<string, unknown> = {}) => ({
      senderKeyId: keyId,
      kind: keyId.startsWith('dpk_') ? ('device' as const) : ('session' as const),
      principalId: 'user:1',
      signingPublicKey: publicKey,
      approvedAt: '2026-12-01T00:00:00.000Z',
      ...extra,
    })
    const value = {
      keyringVersion: 1,
      workspaceId: 'ws',
      revision: 3,
      issuedAt: '2026-12-01T00:00:00.000Z',
      primaryDeviceId: 'dev',
      primarySigningKeyId: own.keyId,
      entries: [
        entry(own.keyId, own.publicKey, { deviceId: 'dev' }),
        entry(full.keyId, full.publicKey),
        entry(view.keyId, view.publicKey, { scope: 'content' }),
      ],
      signature: 'x',
    } as unknown as AuthorizedSenderKeyring
    return { value, own, full, view, fresh, entry }
  }
  const command = (senderKeyId: string, direction = 'command') =>
    JSON.stringify({ senderKeyId, direction, ciphertext: 'sealed' })

  test('reads only the header it needs', () => {
    expect(envelopeSender(command('spk_a'))).toEqual({ senderKeyId: 'spk_a', direction: 'command' })
    expect(envelopeSender('nope')).toBeUndefined()
    expect(envelopeSender('{"senderKeyId":1}')).toBeUndefined()
  })

  test('carries listed peers in, then refuses view, revoked and ungranted senders', async () => {
    const k = await keyring()
    const grants = store()
    let current = k.value
    const ungranted: string[] = []
    const gate = createControlGate({
      store: grants,
      workspaceId: 'ws',
      via: 'direct',
      keyring: async () => current,
      own: async () => new Set([k.own.keyId]),
      onUngranted: (entry) => ungranted.push(entry.senderKeyId),
    })
    // This machine's own key is never gated, and a non-command passes to the host.
    expect(await gate(command(k.own.keyId))).toBeUndefined()
    expect(await gate(command(k.full.keyId, 'result'))).toBeUndefined()
    // Peers listed before grants keep their access.
    expect(await gate(command(k.full.keyId))).toBeUndefined()
    expect(grants.find(`key:${k.full.keyId}`, 'ws')).toMatchObject({ migrated: true })
    expect(await gate(command(k.view.keyId))).toEqual({
      status: 403,
      code: 'CONTROL_GRANT_VIEW_ONLY',
    })
    // Revoked here: refused before the host, whatever the keyring still says.
    grants.revokePeer(`key:${k.full.keyId}`, 'ws')
    expect(await gate(command(k.full.keyId))).toEqual({
      status: 403,
      code: 'CONTROL_GRANT_REVOKED',
    })
    // A key the keyring lists later, never approved on this machine, holds no grant.
    current = {
      ...k.value,
      entries: [...k.value.entries, k.entry(k.fresh.keyId, k.fresh.publicKey)],
    } as AuthorizedSenderKeyring
    expect(await gate(command(k.fresh.keyId))).toEqual({
      status: 403,
      code: 'CONTROL_GRANT_REQUIRED',
    })
    expect(ungranted).toEqual([k.fresh.keyId])
    // A key the keyring does not list is the host's to refuse.
    expect(await gate(command('spk_unknown'))).toBeUndefined()
  })

  test('carries in only keys approved before this machine first ran a gate (round-2 N7)', async () => {
    const k = await keyring()
    let clock = new Date('2026-12-02T10:00:00.000Z')
    const grants = store(() => clock)
    let current = k.value
    const gate = createControlGate({
      store: grants,
      workspaceId: 'ws',
      via: 'direct',
      keyring: async () => current,
      own: async () => new Set([k.own.keyId]),
    })
    // The gate records when it was installed as it is made, not at its first check.
    expect(grants.installedAt()).toBe(Date.parse('2026-12-02T10:00:00.000Z'))
    clock = new Date('2026-12-02T12:00:00.000Z')
    // A key approved after the upgrade but before the first command is not carried in.
    current = {
      ...k.value,
      entries: [
        ...k.value.entries,
        k.entry(k.fresh.keyId, k.fresh.publicKey, { approvedAt: '2026-12-02T11:00:00.000Z' }),
      ],
    } as AuthorizedSenderKeyring
    expect(await gate(command(k.full.keyId))).toBeUndefined()
    expect(grants.find(`key:${k.full.keyId}`, 'ws')).toMatchObject({ migrated: true })
    expect(await gate(command(k.fresh.keyId))).toEqual({
      status: 403,
      code: 'CONTROL_GRANT_REQUIRED',
    })
    expect(grants.find(`key:${k.fresh.keyId}`, 'ws')).toBeUndefined()
    // The time is kept: a later gate, or a restart, reads the same one.
    expect(createControlGrantStore({ path: grants.path }).installedAt()).toBe(
      Date.parse('2026-12-02T10:00:00.000Z')
    )
  })

  test('through the account relay a key a manager approved asks this machine once, then its grant counts', async () => {
    const k = await keyring()
    const grants = store()
    const host = await generateRelayEncryptionKeyPair()
    const returnKey = await generateRelayEncryptionKeyPair()
    let now = new Date('2026-12-02T10:00:00.000Z')
    // A command the sender really signed, sealed to this machine ('dev').
    const signed = async (sender: { keyId: string; privateKey: CryptoKey }) =>
      JSON.stringify(
        await sealAuthenticatedRelayCommand({
          recipient: { keyId: host.keyId, publicKey: host.publicKey },
          targetDeviceId: 'dev',
          workspaceId: 'ws',
          commandId: `command-${sender.keyId}`,
          payloadType: 'device_request',
          payloadSchemaVersion: 1,
          issuedAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 60_000).toISOString(),
          plaintext: new TextEncoder().encode('{}'),
          returnKey: { keyId: returnKey.keyId, publicKey: returnKey.publicKey },
          sender: { keyId: sender.keyId, principalId: 'user:1', privateKey: sender.privateKey },
        })
      )
    const asked: string[] = []
    const answers: Array<(decision: true | false | 'denied') => void> = []
    let current: AuthorizedSenderKeyring | undefined
    const gate = createAccountControlGate({
      store: grants,
      workspaceId: 'ws',
      deviceId: 'dev',
      keyring: async () => current,
      own: async () => new Set([k.own.keyId]),
      now: () => now,
      ask: (entry) => {
        asked.push(entry.senderKeyId)
        return new Promise((resolve) => answers.push(resolve))
      },
    })
    const settle = async (decision: true | false | 'denied') => {
      answers.shift()!(decision)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    // Before this machine has verified a keyring, the host's own check is the only one.
    expect(await gate(command(k.full.keyId))).toBeUndefined()
    expect(grants.list()).toEqual([])
    current = k.value
    // Peers approved before grants are carried in once, under the account, by key.
    expect(await gate(command(k.full.keyId))).toBeUndefined()
    expect(grants.find(`key:${k.full.keyId}`, 'ws')).toMatchObject({
      via: 'account',
      access: 'full',
      migrated: true,
    })
    // A key a manager approves later is never granted on its own.
    const second = await generateRelaySigningKeyPair('session')
    current = {
      ...k.value,
      entries: [
        ...k.value.entries,
        k.entry(k.fresh.keyId, k.fresh.publicKey),
        k.entry(second.keyId, second.publicKey),
      ],
    } as AuthorizedSenderKeyring
    // An envelope that only names the key in its header (Adea could make one up) asks nothing.
    expect(await gate(command(k.fresh.keyId))).toEqual({
      status: 403,
      code: 'CONTROL_GRANT_REQUIRED',
    })
    expect(asked).toEqual([])
    // Its own signed command asks this machine's person, once, and waits as pending.
    const fresh = await signed(k.fresh)
    expect(await gate(fresh)).toEqual({ status: 403, code: 'CONTROL_GRANT_PENDING' })
    expect(await gate(fresh)).toEqual({ status: 403, code: 'CONTROL_GRANT_PENDING' })
    expect(asked).toEqual([k.fresh.keyId])
    expect(grants.find(`key:${k.fresh.keyId}`, 'ws')).toBeUndefined()
    // Approved, it holds the access the keyring gives it, kept by its key.
    await settle(true)
    expect(grants.find(`key:${k.fresh.keyId}`, 'ws')).toMatchObject({
      via: 'account',
      access: 'full',
      direction: 'it-controls-this',
    })
    expect(await gate(fresh)).toBeUndefined()
    // No answer in time grants nothing, and the key raises no prompt for ten minutes (round-2
    // N9); after that one command asks again, and a denial is never asked about again.
    let other = await signed(second)
    expect(await gate(other)).toEqual({ status: 403, code: 'CONTROL_GRANT_PENDING' })
    await settle(false)
    expect(grants.find(`key:${second.keyId}`, 'ws')).toBeUndefined()
    expect(await gate(other)).toEqual({ status: 403, code: 'CONTROL_GRANT_REQUIRED' })
    now = new Date(now.getTime() + ASK_AGAIN_AFTER_MS - 1_000)
    other = await signed(second)
    expect(await gate(other)).toEqual({ status: 403, code: 'CONTROL_GRANT_REQUIRED' })
    expect(asked).toEqual([k.fresh.keyId, second.keyId])
    now = new Date(now.getTime() + 1_000)
    other = await signed(second)
    expect(await gate(other)).toEqual({ status: 403, code: 'CONTROL_GRANT_PENDING' })
    await settle('denied')
    expect(asked).toEqual([k.fresh.keyId, second.keyId, second.keyId])
    expect(await gate(other)).toEqual({ status: 403, code: 'CONTROL_GRANT_REVOKED' })
    // Even with its revoked grant gone from the store, this run never asks about it again.
    const file = JSON.parse(readFileSync(grants.path, 'utf8')) as { grants: { peerId: string }[] }
    file.grants = file.grants.filter((grant) => grant.peerId !== `key:${second.keyId}`)
    writeFileSync(grants.path, JSON.stringify(file))
    other = await signed(second)
    expect(await gate(other)).toEqual({ status: 403, code: 'CONTROL_GRANT_REVOKED' })
    expect(asked).toHaveLength(3)
    // From then on the grant here decides: narrowed to view, or revoked, it stays so whatever the
    // keyring says, and is never granted again on its own.
    const granted = grants.find(`key:${k.fresh.keyId}`, 'ws')!
    grants.grant({ ...granted, access: 'view' })
    expect(await gate(fresh)).toEqual({ status: 403, code: 'CONTROL_GRANT_VIEW_ONLY' })
    grants.revokePeer(`key:${k.fresh.keyId}`, 'ws')
    expect(await gate(fresh)).toEqual({ status: 403, code: 'CONTROL_GRANT_REVOKED' })
    // This machine's own key, results, and keys the keyring does not list pass to the host.
    expect(await gate(command(k.own.keyId))).toBeUndefined()
    expect(await gate(command(k.fresh.keyId, 'result'))).toBeUndefined()
    expect(await gate(command('spk_unknown'))).toBeUndefined()
  })

  test('through the account relay without anyone to ask, a key with no grant is refused', async () => {
    const k = await keyring()
    const grants = store()
    let current = k.value
    const gate = createAccountControlGate({
      store: grants,
      workspaceId: 'ws',
      deviceId: 'dev',
      keyring: async () => current,
      own: async () => new Set([k.own.keyId]),
    })
    // The first check carries the peers listed then in; the key is approved after that.
    expect(await gate(command(k.full.keyId))).toBeUndefined()
    current = {
      ...k.value,
      entries: [...k.value.entries, k.entry(k.fresh.keyId, k.fresh.publicKey)],
    } as AuthorizedSenderKeyring
    expect(await gate(command(k.fresh.keyId))).toEqual({
      status: 403,
      code: 'CONTROL_GRANT_REQUIRED',
    })
    expect(grants.find(`key:${k.fresh.keyId}`, 'ws')).toBeUndefined()
  })

  test('a store that cannot be read refuses every peer but this machine', async () => {
    const k = await keyring()
    const grants = store()
    const gate = createControlGate({
      store: grants,
      workspaceId: 'ws',
      via: 'direct',
      keyring: async () => k.value,
      own: async () => new Set([k.own.keyId]),
    })
    grants.migrate('other', [])
    writeFileSync(grants.path, 'damaged')
    expect(await gate(command(k.full.keyId))).toEqual({
      status: 503,
      code: 'CONTROL_GRANTS_UNAVAILABLE',
    })
    expect(await gate(command(k.own.keyId))).toBeUndefined()
  })
})
