// Control grants (adea#313): the store a controlled machine keeps of who may control it, and the
// gate that refuses a command whose sender holds no live grant with full access.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import {
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  sealAuthenticatedRelayCommand,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { decodeMachineControlGrant, type DevCommand } from '../../../packages/types/src/dev-runtime'
import { piRelayKeyFingerprint } from '../../../packages/types/src/pi-device-relay'
import {
  registerControlLinksRuntime,
  sshTargetAccess,
} from '../shell/src/dev-runtime/machines/control-register'
import { registerMachinesRuntime } from '../shell/src/dev-runtime/machines/register'
import type { MachineRoots } from '../shell/src/herdr-core/machine-roots'
import type { Machines } from '../shell/src/herdr-core/machines'
import {
  ASK_AGAIN_AFTER_MS,
  controllerLabel,
  createAccountControlGate,
  isOwnWindowEntry,
  OWN_WINDOW_LABEL,
} from '../shell/src/pi-device/account-control-gate'
import { createControlGate, envelopeSender } from '../shell/src/pi-device/control-gate'
import {
  controlAccessFromScope,
  controlAccessScope,
  controlGrantsPath,
  ControlGrantStoreError,
  createControlGrantStore,
  SSH_TARGETS_MIGRATION,
  type ControlGrant,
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
    // The protocol keeps such a key to its own person's machines; there it has full access.
    expect(controlAccessFromScope('own')).toBe('full')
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

  test('a grant on an SSH machine is its own: find keeps meaning this machine', () => {
    const grants = store()
    const here = grants.grant(peer)
    const there = grants.grantOn(here, 'ssh:build', 'full')
    expect(there).toMatchObject({ peerId: 'key:spk_1', target: 'ssh:build', access: 'full' })
    // Granting on a machine never replaces the grant here, and find never answers with it.
    expect(grants.find('key:spk_1', 'ws')?.id).toBe(here.id)
    expect(grants.findOn('key:spk_1', 'ssh:build')?.id).toBe(there.id)
    expect(grants.findOn('key:spk_1', 'ssh:other')).toBeUndefined()
    // Narrowing renews the grant there; a view controller never gets more than view.
    const narrowed = grants.grantOn(here, 'ssh:build', 'view')
    expect(grants.findOn('key:spk_1', 'ssh:build')).toMatchObject({
      id: narrowed.id,
      access: 'view',
    })
    const viewer = grants.grant({ ...peer, peerId: 'key:spk_view', access: 'view' })
    expect(grants.grantOn(viewer, 'ssh:build', 'full').access).toBe('view')
    grants.revoke(narrowed.id)
    expect(grants.findOn('key:spk_1', 'ssh:build')).toBeUndefined()
    expect(grants.find('key:spk_1', 'ws')?.revokedAt).toBeUndefined()
    // A file written before targets still reads, and a target that is not an SSH machine is refused.
    writeFileSync(
      grants.path,
      JSON.stringify({
        version: 1,
        grants: [{ ...peer, id: 'old', grantedAt: '2026-12-01T00:00:00.000Z' }],
        migrated: [],
      })
    )
    expect(grants.find('key:spk_1', 'ws')?.target).toBeUndefined()
    writeFileSync(
      grants.path,
      JSON.stringify({
        version: 1,
        grants: [{ ...peer, id: 'old', grantedAt: 'x', target: 'direct:abc' }],
        migrated: [],
      })
    )
    expect(() => grants.list()).toThrow(ControlGrantStoreError)
  })

  test('carries live full controllers onto the SSH machines already added, once', () => {
    let at = '2026-12-02T10:00:00.000Z'
    const grants = store(() => new Date(at))
    const full = grants.grant(peer)
    grants.grant({ ...peer, peerId: 'key:spk_view', access: 'view' })
    grants.revoke(grants.grant({ ...peer, peerId: 'key:spk_gone' }).id)
    // A controller kept by another store (adea serve's) is carried in too.
    const served = { ...full, id: 'served', peerId: 'key:spk_serve', via: 'direct' as const }
    at = '2026-12-02T11:00:00.000Z'
    expect(grants.migrateTargets([served], ['ssh:build', 'ssh:gpu'])).toBe(4)
    expect(grants.migrated(SSH_TARGETS_MIGRATION)).toBe(true)
    expect(grants.findOn('key:spk_1', 'ssh:gpu')).toMatchObject({
      migrated: true,
      access: 'full',
      grantedAt: at,
    })
    expect(grants.findOn('key:spk_serve', 'ssh:build')?.via).toBe('direct')
    expect(grants.findOn('key:spk_view', 'ssh:build')).toBeUndefined()
    expect(grants.findOn('key:spk_gone', 'ssh:build')).toBeUndefined()
    // Never again: a machine or controller added later starts with no reach.
    const later = grants.grant({ ...peer, peerId: 'key:spk_new' })
    expect(grants.migrateTargets([later], ['ssh:new'])).toBe(0)
    expect(grants.findOn('key:spk_1', 'ssh:new')).toBeUndefined()
    expect(grants.findOn('key:spk_new', 'ssh:build')).toBeUndefined()
  })

  test.each([
    ['revocation', 'store.revoke(grant.id)'],
    ['refusal', "process.env.HALF === '0' ? store.revoke(grant.id) : store.deny(grant)"],
  ])('the app and adea serve changing it at once lose no %s', async (_, change) => {
    const grants = store()
    for (let index = 0; index < 40; index += 1) grants.grant({ ...peer, peerId: `key:${index}` })
    // Two processes, each revoking its own half once both are up. The pause lets the other in: a
    // change waits a second at most for its turn, and a loaded runner needs longer for a tight loop.
    const source = join(import.meta.dir, '../shell/src/pi-device/control-grants.ts')
    const revoke = `
        const { createControlGrantStore } = await import(${JSON.stringify(source)})
        const store = createControlGrantStore({ path: ${JSON.stringify(grants.path)} })
        const mine = store.list().filter((_, index) => index % 2 === Number(process.env.HALF))
        console.log('ready')
        for await (const _ of console) break
        for (const grant of mine) {
          ${change}
          await Bun.sleep(5)
        }`
    const children = ['0', '1'].map((half) =>
      Bun.spawn([process.execPath, '-e', revoke], {
        env: { ...process.env, HALF: half },
        stdin: 'pipe',
        stdout: 'pipe',
      })
    )
    await Promise.all(children.map((child) => child.stdout.getReader().read()))
    for (const child of children) {
      child.stdin.write('go\n')
      void child.stdin.end()
    }
    expect(await Promise.all(children.map((child) => child.exited))).toEqual([0, 0])
    expect(grants.list().filter((grant) => grant.revokedAt === undefined)).toEqual([])
    expect(readdirSync(dirname(grants.path))).toEqual([basename(grants.path)])
  })

  test('a revocation made while a session is being denied is never undone', async () => {
    const grants = store()
    for (let index = 0; index < 40; index += 1) grants.grant({ ...peer, peerId: `key:${index}` })
    // The app denies sessions while `adea serve` revokes. Each lets go of the store between two
    // changes: on a slow disk a loop without a pause can keep the other waiting past its limit.
    const source = join(import.meta.dir, '../shell/src/pi-device/control-grants.ts')
    const change = `
        const { createControlGrantStore } = await import(${JSON.stringify(source)})
        const store = createControlGrantStore({ path: ${JSON.stringify(grants.path)} })
        const mine = store.list()
        console.log('ready')
        for await (const _ of console) break
        for (const [index, grant] of mine.entries()) {
          if (process.env.DENY) store.deny({ ...${JSON.stringify(peer)}, peerId: 'denied:' + index })
          else store.revoke(grant.id)
          await Bun.sleep(5)
        }`
    const children = ['', 'yes'].map((deny) =>
      Bun.spawn([process.execPath, '-e', change], {
        env: { ...process.env, DENY: deny },
        stdin: 'pipe',
        stdout: 'pipe',
      })
    )
    await Promise.all(children.map((child) => child.stdout.getReader().read()))
    for (const child of children) {
      child.stdin.write('go\n')
      void child.stdin.end()
    }
    expect(await Promise.all(children.map((child) => child.exited))).toEqual([0, 0])
    expect(grants.list().filter((grant) => grant.revokedAt === undefined)).toEqual([])
    expect(grants.list().filter((grant) => grant.peerId.startsWith('denied:'))).toHaveLength(40)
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
    let now = new Date('2026-12-02T10:00:00.000Z')
    const signed = await signer(() => now)
    const asked: string[] = []
    const answers: Array<(decision: true | false | 'denied') => void> = []
    let current: AuthorizedSenderKeyring | undefined
    const gate = createAccountControlGate({
      store: grants,
      workspaceId: 'ws',
      deviceId: 'dev',
      deviceSigningKeyId: async () => k.own.keyId,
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

  test('through the account relay a denied key never has access, and an approval that did not save is asked again', async () => {
    const k = await keyring()
    const grants = store()
    const full = () => {
      throw new Error('ENOSPC')
    }
    const answers: Array<(decision: true | 'denied') => void> = []
    let failing = true
    const second = await generateRelaySigningKeyPair('session')
    const signed = await signer(() => new Date())
    let current = k.value
    const gate = createAccountControlGate({
      // The disk fills as the first answer is saved.
      store: {
        ...grants,
        revoke: full,
        grant: (input) => (failing ? full() : grants.grant(input)),
      },
      workspaceId: 'ws',
      deviceId: 'dev',
      deviceSigningKeyId: async () => k.own.keyId,
      keyring: async () => current,
      own: async () => new Set([k.own.keyId]),
      ask: () => new Promise((resolve) => answers.push(resolve)),
    })
    const settle = async (decision: true | 'denied') => {
      answers.shift()!(decision)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    // The keys approved before the first command are carried in; the two after it are asked about.
    expect(await gate(command(k.full.keyId))).toBeUndefined()
    current = {
      ...k.value,
      entries: [
        ...k.value.entries,
        k.entry(k.fresh.keyId, k.fresh.publicKey),
        k.entry(second.keyId, second.publicKey),
      ],
    } as AuthorizedSenderKeyring
    const approved = await signed(k.fresh)
    expect(await gate(approved)).toEqual({ status: 403, code: 'CONTROL_GRANT_PENDING' })
    await settle(true)
    failing = false
    expect(await gate(approved)).toEqual({ status: 403, code: 'CONTROL_GRANT_PENDING' })
    await settle(true)
    expect(await gate(approved)).toBeUndefined()
    const denied = await signed(second)
    expect(await gate(denied)).toEqual({ status: 403, code: 'CONTROL_GRANT_PENDING' })
    await settle('denied')
    expect(grants.find(`key:${second.keyId}`, 'ws')?.revokedAt).toBeDefined()
    expect(await gate(denied)).toEqual({ status: 403, code: 'CONTROL_GRANT_REVOKED' })
  })

  test("only the person's own session whose key the window named is this app's window", async () => {
    const window = await generateRelaySigningKeyPair('session')
    const other = await generateRelaySigningKeyPair('session')
    const code = await piRelayKeyFingerprint(window.publicKey)
    const own = { principalId: 'user:1', isOwnWindow: (asked: string) => asked === code }
    const entry = {
      kind: 'session' as const,
      principalId: 'user:1',
      signingPublicKey: window.publicKey,
    }
    expect(await isOwnWindowEntry(entry, own)).toBe(true)
    expect(await isOwnWindowEntry({ ...entry, signingPublicKey: other.publicKey }, own)).toBe(false)
    expect(await isOwnWindowEntry({ ...entry, principalId: 'user:2' }, own)).toBe(false)
    expect(await isOwnWindowEntry({ ...entry, kind: 'device' }, own)).toBe(false)
    // `adea serve` has no window, so every session is asked about there.
    expect(await isOwnWindowEntry(entry, { principalId: 'user:1' })).toBe(false)
  })

  test('a control prompt says who asks', () => {
    expect(controllerLabel({ kind: 'device', isSelf: true, name: 'Studio Mac' })).toBe('Studio Mac')
    expect(controllerLabel({ kind: 'device', isSelf: true })).toBe('Another machine')
    expect(controllerLabel({ kind: 'session', isSelf: true })).toBe(
      'Another browser, phone or ADEA window signed in as you'
    )
    expect(controllerLabel({ kind: 'session', isSelf: false })).toBe(
      'browser, phone or ADEA window'
    )
  })

  /** Commands a sender really signed, sealed to this machine ('dev'). */
  async function signer(now: () => Date) {
    const host = await generateRelayEncryptionKeyPair()
    const returnKey = await generateRelayEncryptionKeyPair()
    return async (sender: { keyId: string; privateKey: CryptoKey }) =>
      JSON.stringify(
        await sealAuthenticatedRelayCommand({
          recipient: { keyId: host.keyId, publicKey: host.publicKey },
          targetDeviceId: 'dev',
          workspaceId: 'ws',
          commandId: `command-${sender.keyId}`,
          payloadType: 'device_request',
          payloadSchemaVersion: 1,
          issuedAt: now().toISOString(),
          expiresAt: new Date(now().getTime() + 60_000).toISOString(),
          plaintext: new TextEncoder().encode('{}'),
          returnKey: { keyId: returnKey.keyId, publicKey: returnKey.publicKey },
          sender: { keyId: sender.keyId, principalId: 'user:1', privateKey: sender.privateKey },
        })
      )
  }

  test("this app's own window controls this machine unasked; another session signed in as the same person is asked about", async () => {
    const k = await keyring()
    const grants = store()
    const asked: string[] = []
    const windowKeys = new Set<string>()
    const signed = await signer(() => new Date())
    const another = await generateRelaySigningKeyPair('session')
    const current = {
      ...k.value,
      entries: [
        ...k.value.entries,
        k.entry(k.fresh.keyId, k.fresh.publicKey),
        k.entry(another.keyId, another.publicKey),
      ],
    } as AuthorizedSenderKeyring
    grants.migrate('account:ws', [])
    const gate = createAccountControlGate({
      store: grants,
      workspaceId: 'ws',
      deviceId: 'dev',
      deviceSigningKeyId: async () => k.own.keyId,
      keyring: async () => current,
      own: async () => new Set([k.own.keyId]),
      ownWindow: async (entry) => windowKeys.has(entry.senderKeyId),
      ask: (entry) => {
        asked.push(entry.senderKeyId)
        return new Promise(() => {})
      },
    })
    windowKeys.add(k.fresh.keyId)
    // An envelope that only names the window's key proves nothing.
    expect(await gate(command(k.fresh.keyId))).toEqual({
      status: 403,
      code: 'CONTROL_GRANT_REQUIRED',
    })
    expect(grants.find(`key:${k.fresh.keyId}`, 'ws')).toBeUndefined()
    // Its first signed command passes at once, and the grant is listed under its own name.
    expect(await gate(await signed(k.fresh))).toBeUndefined()
    expect(grants.find(`key:${k.fresh.keyId}`, 'ws')).toMatchObject({
      peerLabel: OWN_WINDOW_LABEL,
      peerKind: 'session',
      access: 'full',
    })
    expect(asked).toEqual([])
    // The same person's other session is not this window: it waits for an answer.
    expect(await gate(await signed(another))).toEqual({
      status: 403,
      code: 'CONTROL_GRANT_PENDING',
    })
    expect(asked).toEqual([another.keyId])
    expect(grants.find(`key:${another.keyId}`, 'ws')).toBeUndefined()
    // Revoked here, the window is refused like anyone else, and is not granted again.
    grants.revokePeer(`key:${k.fresh.keyId}`, 'ws')
    expect(await gate(await signed(k.fresh))).toEqual({
      status: 403,
      code: 'CONTROL_GRANT_REVOKED',
    })
  })

  test('a key that may not command this machine is not carried in as a grant (adea#503)', async () => {
    const k = await keyring()
    const run = async (machine: object, sender: object) => {
      const grants = store()
      const entries = [
        k.entry(k.own.keyId, k.own.publicKey, { deviceId: 'dev', ...machine }),
        k.entry(k.full.keyId, k.full.publicKey, sender),
      ]
      const gate = createControlGate({
        store: grants,
        workspaceId: 'ws',
        via: 'account',
        keyring: async () => ({ ...k.value, entries }) as unknown as AuthorizedSenderKeyring,
        own: async () => new Set([k.own.keyId]),
      })
      await gate.carryIn()
      return grants.list().length
    }
    // The owner's key on a member's machine, and a member's limited key on the owner's.
    expect(await run({ principalId: 'user:2', scope: 'own' }, {})).toBe(0)
    expect(await run({ principalId: 'user:2' }, { scope: 'own' })).toBe(0)
    // Their own machine, and a workspace without the limit, as before.
    expect(await run({ scope: 'own' }, { scope: 'own' })).toBe(1)
    expect(await run({ principalId: 'user:2' }, {})).toBe(1)
  })

  test("a machine limited to its own person never asks about anyone else's key (adea#503)", async () => {
    const k = await keyring()
    const grants = store()
    grants.migrate('account:ws', [])
    const signed = await signer(() => new Date())
    const asked: string[] = []
    const machine = (extra: Record<string, unknown>) =>
      k.entry(k.own.keyId, k.own.publicKey, { deviceId: 'dev', ...extra })
    let entries: unknown[] = []
    const gate = createAccountControlGate({
      store: grants,
      workspaceId: 'ws',
      deviceId: 'dev',
      deviceSigningKeyId: async () => k.own.keyId,
      keyring: async () => ({ ...k.value, entries }) as unknown as AuthorizedSenderKeyring,
      own: async () => new Set([k.own.keyId]),
      ask: (entry) => {
        asked.push(entry.senderKeyId)
        return new Promise(() => {})
      },
    })
    const refused = { status: 403, code: 'CONTROL_GRANT_REQUIRED' }
    const fromFresh = await signed(k.fresh)
    // The owner's unlimited key, on a member's machine.
    entries = [
      machine({ principalId: 'user:2', scope: 'own' }),
      k.entry(k.fresh.keyId, k.fresh.publicKey),
    ]
    expect(await gate(fromFresh)).toEqual(refused)
    // A member's limited key, on the owner's machine.
    entries = [
      machine({ principalId: 'user:2' }),
      k.entry(k.fresh.keyId, k.fresh.publicKey, { scope: 'own' }),
    ]
    expect(await gate(fromFresh)).toEqual(refused)
    expect(asked).toEqual([])
    // The same limited key, on its own person's machine: that person is asked, as before.
    entries = [
      machine({ scope: 'own' }),
      k.entry(k.fresh.keyId, k.fresh.publicKey, { scope: 'own' }),
    ]
    expect(await gate(fromFresh)).toEqual({ status: 403, code: 'CONTROL_GRANT_PENDING' })
    expect(asked).toEqual([k.fresh.keyId])
  })

  test('through the account relay without anyone to ask, a key with no grant is refused', async () => {
    const k = await keyring()
    const grants = store()
    let current = k.value
    const gate = createAccountControlGate({
      store: grants,
      workspaceId: 'ws',
      deviceId: 'dev',
      deviceSigningKeyId: async () => k.own.keyId,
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

describe('grants on SSH machines, as the window manages them', () => {
  const scope = {
    accountId: 'local',
    workspaceId: 'local',
    runtimeNodeId: 'n',
  } as unknown as DevCommand['scope']

  function links() {
    let at = Date.parse('2026-12-02T10:00:00.000Z')
    const now = () => new Date((at += 1_000))
    const dir = mkdtempSync(join(tmpdir(), 'adea-grants-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const own = createControlGrantStore({ path: controlGrantsPath(dir), now })
    const sources = [{ store: own, revoke: async (grant: ControlGrant) => own.revoke(grant.id) }]
    const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
    const authority: Parameters<typeof registerControlLinksRuntime>[0]['authority'] = {
      registerCommandProvider: (operation, handler) => {
        providers.set(operation, handler as (command: DevCommand) => Promise<unknown>)
      },
    }
    const sshMachines = ['build']
    registerControlLinksRuntime({
      authority,
      scope,
      grants: sources,
      sshMachines: async () => sshMachines,
    })
    registerMachinesRuntime({
      authority,
      scope,
      machines: {
        list: async () => sshMachines.map((name) => ({ name })),
        remove: async (name: string) => {
          sshMachines.splice(sshMachines.indexOf(name), 1)
        },
      } as unknown as Machines,
      roots: { roots: () => [] } as unknown as MachineRoots,
      grants: own,
    })
    const call = (operation: string, body: Record<string, unknown>) =>
      providers.get(operation)!({ scope, body } as DevCommand) as Promise<any>
    return { own, sources, call, sshMachines }
  }

  test('gives, narrows and revokes a controller’s access to one SSH machine', async () => {
    const { own, sources, call } = links()
    const mac = own.grant({ ...peer, peerId: 'device:mac', peerLabel: 'Mac', via: 'account' })
    const set = await call('dev.machine.grantSet', {
      grantId: mac.id,
      target: 'ssh:build',
      access: 'view',
    })
    expect(decodeMachineControlGrant(set)).toMatchObject({
      target: 'ssh:build',
      access: 'view',
      controllerGrantId: mac.id,
    })
    // This machine's list is as it was; the SSH machine's lists its controllers' grants there.
    expect((await call('dev.machine.grantList', {})).items.map((g: any) => g.id)).toEqual([mac.id])
    const there = await call('dev.machine.grantList', { target: 'ssh:build' })
    expect(there.items).toEqual([set])
    expect(sshTargetAccess(sources, 'device:mac', 'ssh:build')).toBe('view')
    await call('dev.machine.grantSet', { grantId: mac.id, target: 'ssh:build', access: 'full' })
    expect(sshTargetAccess(sources, 'device:mac', 'ssh:build')).toBe('full')
    // Only machines this computer added, and only grants on this machine, can be named.
    await expect(
      call('dev.machine.grantSet', { grantId: mac.id, target: 'ssh:gone', access: 'full' })
    ).rejects.toMatchObject({ code: 'not_found' })
    await expect(
      call('dev.machine.grantSet', { grantId: set.id, target: 'ssh:build', access: 'full' })
    ).rejects.toMatchObject({ code: 'not_found' })
    // Off is a revoke of the grant there.
    const current = (await call('dev.machine.grantList', { target: 'ssh:build' })).items[0]
    await call('dev.machine.grantRevoke', { id: current.id })
    expect((await call('dev.machine.grantList', { target: 'ssh:build' })).items).toEqual([])
    expect(sshTargetAccess(sources, 'device:mac', 'ssh:build')).toBeUndefined()
  })

  test('a view controller cannot be given full there; a revoked one loses its machines', async () => {
    const { own, sources, call } = links()
    const viewer = own.grant({ ...peer, peerId: 'key:view', access: 'view' })
    await expect(
      call('dev.machine.grantSet', { grantId: viewer.id, target: 'ssh:build', access: 'full' })
    ).rejects.toMatchObject({ code: 'invalid_state' })
    const mac = own.grant({ ...peer, peerId: 'device:mac' })
    await call('dev.machine.grantSet', { grantId: mac.id, target: 'ssh:build', access: 'full' })
    await call('dev.machine.grantRevoke', { id: mac.id })
    expect(own.findOn('device:mac', 'ssh:build')).toBeUndefined()
    // Approved again later, it starts with no reach there.
    own.grant({ ...peer, peerId: 'device:mac' })
    expect(sshTargetAccess(sources, 'device:mac', 'ssh:build')).toBeUndefined()
  })

  test('a grant there counts only while the one here it was made from is the live one', () => {
    const { own, sources } = links()
    const mac = own.grant({ ...peer, peerId: 'device:mac' })
    own.grantOn(mac, 'ssh:build', 'full')
    expect(sshTargetAccess(sources, 'device:mac', 'ssh:build')).toBe('full')
    // Approved again (a revocation another process made, then a new approval): no reach.
    own.grant({ ...peer, peerId: 'device:mac' })
    expect(sshTargetAccess(sources, 'device:mac', 'ssh:build')).toBeUndefined()
  })

  test('removing an SSH machine ends the access others had to it', async () => {
    const { own, sources, call, sshMachines } = links()
    const mac = own.grant({ ...peer, peerId: 'device:mac' })
    await call('dev.machine.grantSet', { grantId: mac.id, target: 'ssh:build', access: 'full' })
    await call('dev.machine.remove', { name: 'build' })
    expect(sshMachines).toEqual([])
    // Another host added later under the same name starts with no reach.
    sshMachines.push('build')
    expect(sshTargetAccess(sources, 'device:mac', 'ssh:build')).toBeUndefined()
    expect((await call('dev.machine.grantList', { target: 'ssh:build' })).items).toEqual([])
    // It still controls this machine.
    expect(own.find('device:mac', peer.workspaceId)?.revokedAt).toBeUndefined()
  })
})
