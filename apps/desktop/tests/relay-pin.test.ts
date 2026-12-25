// The relay primary pin must survive the real macOS keychain store, which only holds 32-byte
// values. Pinning the raw `[deviceId, publicKey]` JSON failed there and surfaced as
// relay_primary_changed on every pairing, so the desktop never hosted a workspace's relay.
//
// On Linux and Windows the keyring store only holds the slots it sets up at boot, and the pin's
// workspace is only known once the machine pairs. Its save was refused and reported as a changed
// key, so no Linux machine could pair its Pi host with a hosted workspace. The pins now live in a
// sealed file beside the keyring, and a store that cannot keep one says so.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveBootCredentialStore } from '../shell/src/bun/boot-credential-store'
import {
  KeychainAccessError,
  createSecretServiceVaultKeyStore,
  createSystemVaultKeyStore,
  type BunSecretsApi,
  type SecurityCommandRunner,
  type VaultKeyStore,
} from '../shell/src/dev-runtime/vault'
import {
  deriveRelayPinKey,
  loadPiDeviceSeed,
  PI_DEVICE_SEED_ACCOUNT,
  PI_DEVICE_SEED_SERVICE,
} from '../shell/src/pi-device/identity'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import {
  PiDeviceRelayPinError,
  PiDeviceRelayPinStoreError,
  pinRelayPrimary,
  relayPinDirectory,
  relayPinsOutsideKeyring,
} from '../shell/src/pi-device/relay-pin'

/** A scripted `security` CLI over an in-memory keychain. */
function fakeKeychain(): { store: VaultKeyStore; items: Map<string, string> } {
  const items = new Map<string, string>()
  const arg = (args: string[], flag: string) => args[args.indexOf(flag) + 1] ?? ''
  const runSecurity: SecurityCommandRunner = (args) => {
    const key = `${arg(args, '-s')}\u0000${arg(args, '-a')}`
    if (args[0] === 'add-generic-password') {
      items.set(key, arg(args, '-w'))
      return Buffer.alloc(0)
    }
    if (args[0] === 'find-generic-password') {
      const value = items.get(key)
      if (value !== undefined) return Buffer.from(`${value}\n`)
    }
    if (args[0] === 'delete-generic-password' && items.delete(key)) return Buffer.alloc(0)
    throw new KeychainAccessError('item_not_found', 'keychain item not found', 44)
  }
  return { store: createSystemVaultKeyStore({ runSecurity }), items }
}

/** A file-style store with no size limit, like the CLI's file secret store. */
function unlimitedStore(): VaultKeyStore {
  const items = new Map<string, Buffer>()
  return {
    get: (service, account) => items.get(`${service}\u0000${account}`),
    set: (service, account, value) => void items.set(`${service}\u0000${account}`, value),
    delete: (service, account) => void items.delete(`${service}\u0000${account}`),
  } as VaultKeyStore
}

/** The Secret Service as Bun.secrets reaches it, kept in a map that outlives one app start. */
function fakeKeyring(): { secrets: BunSecretsApi; items: Map<string, string> } {
  const items = new Map<string, string>()
  return {
    items,
    secrets: {
      get: async ({ service, name }) => items.get(`${service}\u0000${name}`) ?? null,
      set: async ({ service, name, value }) => void items.set(`${service}\u0000${name}`, value),
      delete: async ({ service, name }) => items.delete(`${service}\u0000${name}`),
    },
  }
}

/** One app start on Linux: the keyring store as boot opens it, with the relay pins beside it. */
async function linuxStart(secrets: BunSecretsApi, dataDir: string): Promise<VaultKeyStore> {
  let opened: VaultKeyStore | undefined
  const store = await createSecretServiceVaultKeyStore({
    secrets,
    extraSlots: [{ service: PI_DEVICE_SEED_SERVICE, account: PI_DEVICE_SEED_ACCOUNT }],
    outside: relayPinsOutsideKeyring({
      dataDir,
      key: () => deriveRelayPinKey(loadPiDeviceSeed(opened!)),
    }),
  })
  opened = store
  return store
}

function pairing(
  primaryDeviceId: string,
  primarySigningPublicKey: string,
  controlPlaneWorkspaceId = 'wsp_01TEST'
): PiDevicePairing {
  return {
    runtimeNodeId: 'rn_this',
    runtimeNodeRefId: 'rnr_this',
    assertionIssuer: 'issuer',
    keyId: 'kid',
    controlPlaneWorkspaceId,
    relay: { principalId: 'prn_1', primaryDeviceId, primarySigningPublicKey },
  }
}

const primary = pairing('rnr_01M715R0PRIMARY', 'q_24lIo37-a-43-character-public-key-value-ARlo')

describe('relay primary pin', () => {
  test('pins in the macOS keychain store and accepts the same primary again', () => {
    const { store, items } = fakeKeychain()
    expect(pinRelayPrimary(store, primary)).toBe(primary)
    expect(items.size).toBe(1)
    expect(pinRelayPrimary(store, primary)).toBe(primary)
  })

  test('refuses a different primary device or key in the keychain store', () => {
    const { store } = fakeKeychain()
    pinRelayPrimary(store, primary)
    expect(() =>
      pinRelayPrimary(store, pairing('rnr_other', primary.relay.primarySigningPublicKey))
    ).toThrow(PiDeviceRelayPinError)
    expect(() =>
      pinRelayPrimary(store, pairing(primary.relay.primaryDeviceId, 'other-key'))
    ).toThrow(PiDeviceRelayPinError)
  })

  test('still accepts a raw pin an earlier version wrote to a file store', () => {
    const store = unlimitedStore()
    const raw = Buffer.from(
      JSON.stringify([primary.relay.primaryDeviceId, primary.relay.primarySigningPublicKey])
    )
    store.set(PI_DEVICE_SEED_SERVICE, `relay-primary:${primary.controlPlaneWorkspaceId}`, raw)
    expect(pinRelayPrimary(store, primary)).toBe(primary)
    expect(() => pinRelayPrimary(store, pairing('rnr_other', 'other-key'))).toThrow(
      PiDeviceRelayPinError
    )
  })
})

describe('relay primary pin on a keyring store that holds only its boot slots', () => {
  const scratch = () => mkdtempSync(join(tmpdir(), 'adea-relay-pin-'))

  test('pairs a new workspace, and the next start finds the same pin', async () => {
    const dataDir = scratch()
    try {
      const { secrets, items } = fakeKeyring()
      const first = await linuxStart(secrets, dataDir)
      expect(pinRelayPrimary(first, primary)).toBe(primary)
      // The keyring keeps only its boot slots; the pin is a sealed file under the data directory.
      expect(items.size).toBe(2)
      const files = readdirSync(relayPinDirectory(dataDir))
      expect(files).toHaveLength(1)
      expect(readFileSync(join(relayPinDirectory(dataDir), files[0]!), 'utf8')).not.toContain(
        primary.relay.primaryDeviceId
      )

      const restarted = await linuxStart(secrets, dataDir)
      expect(
        restarted.get(PI_DEVICE_SEED_SERVICE, `relay-primary:${primary.controlPlaneWorkspaceId}`)
      ).toEqual(
        first.get(PI_DEVICE_SEED_SERVICE, `relay-primary:${primary.controlPlaneWorkspaceId}`)
      )
      expect(pinRelayPrimary(restarted, primary)).toBe(primary)
      // A second workspace pins on its own.
      const other = pairing('rnr_01M715R0OTHER', 'b'.repeat(43), 'wsp_01OTHER')
      expect(pinRelayPrimary(restarted, other)).toBe(other)
      expect(readdirSync(relayPinDirectory(dataDir))).toHaveLength(2)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a genuinely changed primary is still refused after a restart', async () => {
    const dataDir = scratch()
    try {
      const { secrets } = fakeKeyring()
      pinRelayPrimary(await linuxStart(secrets, dataDir), primary)
      const restarted = await linuxStart(secrets, dataDir)
      expect(() =>
        pinRelayPrimary(restarted, pairing(primary.relay.primaryDeviceId, 'other-key'))
      ).toThrow(PiDeviceRelayPinError)
      expect(() =>
        pinRelayPrimary(restarted, pairing('rnr_other', primary.relay.primarySigningPublicKey))
      ).toThrow(PiDeviceRelayPinError)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a pin file that was edited, swapped or sealed on another machine is unreadable', async () => {
    const dataDir = scratch()
    try {
      const { secrets } = fakeKeyring()
      const store = await linuxStart(secrets, dataDir)
      const other = pairing('rnr_01M715R0OTHER', 'b'.repeat(43), 'wsp_01OTHER')
      pinRelayPrimary(store, primary)
      pinRelayPrimary(store, other)
      const directory = relayPinDirectory(dataDir)
      const [a, b] = readdirSync(directory).map((name) => join(directory, name))
      // Another workspace's pin copied over this one does not open as this one's.
      writeFileSync(a!, readFileSync(b!))
      const thrown = [primary, other].map((entry) => {
        try {
          pinRelayPrimary(store, entry)
          return undefined
        } catch (error) {
          return error
        }
      })
      expect(thrown.filter((error) => error instanceof PiDeviceRelayPinStoreError)).toHaveLength(1)
      expect(thrown.some((error) => error instanceof PiDeviceRelayPinError)).toBe(false)
      // A pin sealed under another machine's seed does not open either, and is never re-pinned.
      const elsewhere = await linuxStart(fakeKeyring().secrets, dataDir)
      let error: unknown
      try {
        pinRelayPrimary(elsewhere, primary)
      } catch (caught) {
        error = caught
      }
      expect(error).toBeInstanceOf(PiDeviceRelayPinStoreError)
      expect((error as PiDeviceRelayPinStoreError).action).toBe('read')
      expect((error as Error).message).toBe('PI_DEVICE_RELAY_PIN_UNREADABLE')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a store that refuses to keep the pin reports that, not a changed key', async () => {
    const { secrets } = fakeKeyring()
    // The keyring store without the pin file: the shape that shipped, which refused the slot.
    const store = await createSecretServiceVaultKeyStore({
      secrets,
      extraSlots: [{ service: PI_DEVICE_SEED_SERVICE, account: PI_DEVICE_SEED_ACCOUNT }],
    })
    let error: unknown
    try {
      pinRelayPrimary(store, primary)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(PiDeviceRelayPinStoreError)
    expect(error).not.toBeInstanceOf(PiDeviceRelayPinError)
    expect((error as PiDeviceRelayPinStoreError).action).toBe('save')
    expect((error as Error).message).toBe('PI_DEVICE_RELAY_PIN_NOT_SAVED')
    // A store that accepts the write but does not keep it is the same failure.
    const forgetful = {
      ...unlimitedStore(),
      set: () => undefined,
    } as VaultKeyStore
    expect(() => pinRelayPrimary(forgetful, primary)).toThrow('PI_DEVICE_RELAY_PIN_NOT_SAVED')
  })

  test('only relay pin slots leave the keyring; any other new slot is still refused', async () => {
    const dataDir = scratch()
    try {
      const store = await linuxStart(fakeKeyring().secrets, dataDir)
      expect(() => store.set(PI_DEVICE_SEED_SERVICE, 'some-secret', Buffer.alloc(32, 1))).toThrow(
        'unknown key slot'
      )
      expect(() => store.set('com.example', 'relay-primary:wsp', Buffer.alloc(32, 1))).toThrow(
        'unknown key slot'
      )
      expect(() =>
        store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, Buffer.alloc(32, 1))
      ).toThrow('key replacement is refused')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform !== 'linux' && process.platform !== 'win32')(
    'the boot store keeps the pin across a restart',
    async () => {
      const dataDir = scratch()
      try {
        const { secrets } = fakeKeyring()
        const boot = () =>
          resolveBootCredentialStore({
            secrets,
            runtimeVersion: '1.4.5',
            dataDir,
          })
        const first = await boot()
        expect(first.degraded).toBe(false)
        expect(pinRelayPrimary(first.store, primary)).toBe(primary)
        const second = await boot()
        expect(pinRelayPrimary(second.store, primary)).toBe(primary)
        expect(() => pinRelayPrimary(second.store, pairing('rnr_other', 'other-key'))).toThrow(
          PiDeviceRelayPinError
        )
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    }
  )
})
