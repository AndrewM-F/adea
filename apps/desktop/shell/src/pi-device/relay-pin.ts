// The primary device key this machine trusts for one workspace's sender keyring. The first pairing
// pins it in the OS credential store; every later pairing must name the same device and key. A
// different answer means the primary device changed or Adea is lying about it, and this machine
// stops serving the workspace rather than trust a keyring it never approved.
import { createHash } from 'node:crypto'

import type { VaultKeyStore } from '../dev-runtime/vault'
import { PI_DEVICE_SEED_SERVICE } from './identity'
import type { PiDevicePairing } from './pairing'

export class PiDeviceRelayPinError extends Error {
  constructor() {
    super('PI_DEVICE_RELAY_PRIMARY_CHANGED')
  }
}

/**
 * Returns the pairing unchanged once its primary device matches the pin, pinning it first.
 *
 * The pin is the SHA-256 of `[primaryDeviceId, primarySigningPublicKey]`: the macOS keychain store
 * only holds 32-byte values, so pinning the raw JSON failed there and was reported as a changed
 * primary. A pin written raw by an earlier version (file secret stores accepted it) still matches.
 */
export function pinRelayPrimary(store: VaultKeyStore, pairing: PiDevicePairing): PiDevicePairing {
  const account = `relay-primary:${pairing.controlPlaneWorkspaceId}`
  const raw = Buffer.from(
    JSON.stringify([pairing.relay.primaryDeviceId, pairing.relay.primarySigningPublicKey])
  )
  const presented = createHash('sha256').update(raw).digest()
  const pinned = store.get(PI_DEVICE_SEED_SERVICE, account)
  if (!pinned) {
    store.set(PI_DEVICE_SEED_SERVICE, account, presented)
    if (!store.get(PI_DEVICE_SEED_SERVICE, account)?.equals(presented))
      throw new PiDeviceRelayPinError()
    return pairing
  }
  if (!pinned.equals(presented) && !pinned.equals(raw)) throw new PiDeviceRelayPinError()
  return pairing
}
