// The primary device key this machine trusts for one workspace's sender keyring. The first pairing
// pins it in the OS credential store; every later pairing must name the same device and key. A
// different answer means the primary device changed or Adea is lying about it, and this machine
// stops serving the workspace rather than trust a keyring it never approved.
//
// A store that cannot read or keep the pin is a different failure from a changed key, and is
// reported as one: the key did not change, this machine just has nowhere to remember it.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import type { OutsideKeyringSlots, VaultKeyStore } from '../dev-runtime/vault'
import { writeFileDurably } from '../durable-file'
import { PI_DEVICE_SEED_SERVICE } from './identity'
import type { PiDevicePairing } from './pairing'
import { openJson, sealJson } from './sealed-json'

/** The pinned primary differs from the one Adea presented. */
export class PiDeviceRelayPinError extends Error {
  constructor() {
    super('PI_DEVICE_RELAY_PRIMARY_CHANGED')
  }
}

/** The credential store could not read the pin, or did not keep it. The key did not change. */
export class PiDeviceRelayPinStoreError extends Error {
  constructor(
    readonly action: 'read' | 'save',
    options?: { cause?: unknown }
  ) {
    super(
      action === 'read' ? 'PI_DEVICE_RELAY_PIN_UNREADABLE' : 'PI_DEVICE_RELAY_PIN_NOT_SAVED',
      options
    )
  }
}

const RELAY_PRIMARY_ACCOUNT_PREFIX = 'relay-primary:'

/** The store account that holds one workspace's pin. */
export function relayPrimaryAccount(workspaceId: string): string {
  return `${RELAY_PRIMARY_ACCOUNT_PREFIX}${workspaceId}`
}

/** True for a relay pin slot: the only slots the keyring store may keep outside the keyring. */
export function isRelayPinSlot(service: string, account: string): boolean {
  return (
    service === PI_DEVICE_SEED_SERVICE &&
    account.startsWith(RELAY_PRIMARY_ACCOUNT_PREFIX) &&
    account.length > RELAY_PRIMARY_ACCOUNT_PREFIX.length
  )
}

/**
 * Returns the pairing unchanged once its primary device matches the pin, pinning it first.
 *
 * The pin is the SHA-256 of `[primaryDeviceId, primarySigningPublicKey]`: the macOS keychain store
 * only holds 32-byte values, so pinning the raw JSON failed there and was reported as a changed
 * primary. A pin written raw by an earlier version (file secret stores accepted it) still matches.
 *
 * Throws `PiDeviceRelayPinError` only when a pin exists and names another primary;
 * `PiDeviceRelayPinStoreError` when the store cannot read the pin or does not keep a new one.
 */
export function pinRelayPrimary(store: VaultKeyStore, pairing: PiDevicePairing): PiDevicePairing {
  const account = relayPrimaryAccount(pairing.controlPlaneWorkspaceId)
  const raw = Buffer.from(
    JSON.stringify([pairing.relay.primaryDeviceId, pairing.relay.primarySigningPublicKey])
  )
  const presented = createHash('sha256').update(raw).digest()
  let pinned: Buffer | undefined
  try {
    pinned = store.get(PI_DEVICE_SEED_SERVICE, account)
  } catch (error) {
    throw new PiDeviceRelayPinStoreError('read', { cause: error })
  }
  if (!pinned) {
    let kept: Buffer | undefined
    try {
      store.set(PI_DEVICE_SEED_SERVICE, account, presented)
      kept = store.get(PI_DEVICE_SEED_SERVICE, account)
    } catch (error) {
      throw new PiDeviceRelayPinStoreError('save', { cause: error })
    }
    if (!kept?.equals(presented)) throw new PiDeviceRelayPinStoreError('save')
    return pairing
  }
  if (!pinned.equals(presented) && !pinned.equals(raw)) throw new PiDeviceRelayPinError()
  return pairing
}

/** Where the desktop keeps the relay pins its keyring store does not hold. */
export function relayPinDirectory(dataDir: string): string {
  return join(dataDir, 'components', 'pi-relay')
}

/**
 * The relay pins for a keyring store that only holds the slots it set up at boot (Linux's Secret
 * Service and Windows' Credential Manager through Bun.secrets): the workspace is only known once
 * the machine pairs, after boot. A pin is a digest of a public key, not a secret, so it lives in a
 * file under the data directory, one per workspace, sealed (sealed-json.ts) under a key from the
 * device seed in that keyring. The seal binds the pin to its slot, so a pin edited, copied from
 * another workspace or from another machine does not open, and reading it fails rather than
 * answering "absent", which would let the next pairing pin whatever Adea presents.
 */
export function createRelayPinFileStore(options: {
  directory: string
  /** The 32-byte sealing key (identity.ts `deriveRelayPinKey`). */
  key: () => Buffer
}): VaultKeyStore {
  const pathOf = (service: string, account: string) =>
    join(
      options.directory,
      `relay-primary-${createHash('sha256').update(`${service}\u0000${account}`).digest('hex')}.pin.json`
    )
  const checked = (service: string, account: string) => {
    if (!isRelayPinSlot(service, account)) throw new Error('RELAY_PIN_SLOT_UNKNOWN')
    return pathOf(service, account)
  }
  return {
    get(service, account) {
      const path = checked(service, account)
      if (!existsSync(path)) return undefined
      const value = openJson(options.key(), readFileSync(path, 'utf8')) as {
        service?: unknown
        account?: unknown
        pin?: unknown
      }
      if (value?.service !== service || value.account !== account || typeof value.pin !== 'string')
        throw new Error('SEALED_FILE_UNREADABLE')
      const pin = Buffer.from(value.pin, 'base64')
      if (pin.toString('base64') !== value.pin) throw new Error('SEALED_FILE_UNREADABLE')
      return pin
    },
    set(service, account, pin) {
      const path = checked(service, account)
      writeFileDurably(
        path,
        sealJson(options.key(), {
          service,
          account,
          pin: Buffer.from(pin).toString('base64'),
        })
      )
    },
    delete(service, account) {
      rmSync(checked(service, account), { force: true })
    },
  }
}

/** The keyring store's outside slots for the relay pins, sealed under `key`. */
export function relayPinsOutsideKeyring(options: {
  dataDir: string
  key: () => Buffer
}): OutsideKeyringSlots {
  return {
    holds: isRelayPinSlot,
    store: createRelayPinFileStore({
      directory: relayPinDirectory(options.dataDir),
      key: options.key,
    }),
  }
}
