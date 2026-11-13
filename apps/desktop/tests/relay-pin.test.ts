// The relay primary pin must survive the real macOS keychain store, which only holds 32-byte
// values. Pinning the raw `[deviceId, publicKey]` JSON failed there and surfaced as
// relay_primary_changed on every pairing, so the desktop never hosted a workspace's relay.
import { describe, expect, test } from 'bun:test'

import {
  KeychainAccessError,
  createSystemVaultKeyStore,
  type SecurityCommandRunner,
  type VaultKeyStore,
} from '../shell/src/dev-runtime/vault'
import { PI_DEVICE_SEED_SERVICE } from '../shell/src/pi-device/identity'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import { PiDeviceRelayPinError, pinRelayPrimary } from '../shell/src/pi-device/relay-pin'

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

function pairing(primaryDeviceId: string, primarySigningPublicKey: string): PiDevicePairing {
  return {
    runtimeNodeId: 'rn_this',
    runtimeNodeRefId: 'rnr_this',
    assertionIssuer: 'issuer',
    keyId: 'kid',
    controlPlaneWorkspaceId: 'wsp_01TEST',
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
