// The machine's Pi device identity: one random 32-byte seed in the OS credential store, from which
// every key the device Pi host needs is derived. The seed never leaves the machine and is never
// written to disk; Adea only ever sees the two public keys this machine pairs with.
//
//   signing     Ed25519, the runtime node signing key: pairs the machine, signs its relay connect
//               assertion and the Pi host's product reads back to Adea.
//   encryption  X25519, the node's command-encryption key (pairing requires one, distinct).
//   hostSecret  the Pi host's CONTROL_PLANE_SECRET_ENCRYPTION_KEY, which seals the provider keys
//               the user enters on this machine inside its local vault.
//   contentKey   the root every version of this primary device's workspace content keys is expanded
//               from (relay-content-keys.ts); a key leaves the machine only wrapped to an approved key.
//   localService Ed25519, the key the shell signs its own loopback calls to the Pi host with
//               (local-credentials.ts); only this machine's host trusts it, and Adea never sees it.
//
// The end-to-end relay uses the signing and encryption keys as this device's `dpk_` and `hpk_`
// keys: the Pi host receives their raw 32-byte private halves over stdin (`relaySecrets`).
//
// Each key is an HKDF expansion of the seed under its own label, so no derived key reveals another.
import {
  createHmac,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto'

import { ACTIVE_DESKTOP_PROFILE, credentialServiceName } from '../desktop-profile'
import { KeychainAccessError, type VaultKeyStore } from '../dev-runtime/vault'

/** `com.adea.desktop.pi-device`, with `.<profile>` under `ADEA_PROFILE` (desktop-profile.ts). */
export const PI_DEVICE_SEED_SERVICE = credentialServiceName(
  'com.adea.desktop.pi-device',
  ACTIVE_DESKTOP_PROFILE
)
export const PI_DEVICE_SEED_ACCOUNT = 'node-seed-v1'

/** PKCS#8 prefixes for a raw 32-byte Ed25519 / X25519 private key. */
const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex')
const X25519_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex')

export type PiDeviceIdentity = Readonly<{
  signingKey: KeyObject
  /** Raw Ed25519 public key, base64url (the runtime node registry's form). */
  signingPublicKey: string
  /** Raw X25519 public key, base64url. */
  encryptionPublicKey: string
  /** The Pi host's vault key, base64. */
  hostSecret: string
  localServiceKey: KeyObject
  /** Raw Ed25519 public key, base64url: the host's trusted key for `localServiceKey`. */
  localServicePublicKey: string
  /** The root of the workspace content keys this device makes as a primary device, base64url. */
  contentKeySeed: string
  /** The raw private halves of the signing and encryption keys, base64url, for the relay. */
  relaySecrets: Readonly<{ signingSeed: string; encryptionPrivateKey: string }>
}>

const KEYCHAIN_TIMEOUT_BACKOFF_MS = 30_000
const seedTimeouts = new WeakMap<VaultKeyStore, { error: Error; retryAt: number }>()

/** Reads the seed, minting it on first use. A store that cannot answer fails closed. */
export function loadPiDeviceSeed(store: VaultKeyStore, now = () => performance.now()): Buffer {
  const previous = seedTimeouts.get(store)
  if (previous && now() < previous.retryAt) throw previous.error
  seedTimeouts.delete(store)

  try {
    const existing = store.get(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT)
    if (existing) {
      if (existing.byteLength !== 32) throw new Error('PI_DEVICE_SEED_INVALID')
      return existing
    }
    const seed = randomBytes(32)
    // Two processes may both find none (`adea serve` and another command on a new machine): with a
    // store that can tell, the first one's seed is the machine's, and both use it.
    if (store.create) {
      store.create(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
      const kept = store.get(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT)
      if (kept?.byteLength !== 32) throw new Error('PI_DEVICE_SEED_NOT_RETAINED')
      return kept
    }
    store.set(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT, seed)
    const written = store.get(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT)
    if (!written?.equals(seed)) throw new Error('PI_DEVICE_SEED_NOT_RETAINED')
    return seed
  } catch (error) {
    if (error instanceof Error) {
      // Desktop boot may wrap the vault's refusal once more to keep public diagnostics fixed.
      const cause = error.cause
      const keychain =
        cause instanceof KeychainAccessError
          ? cause
          : cause instanceof Error
            ? cause.cause
            : undefined
      if (keychain instanceof KeychainAccessError && keychain.reason === 'timeout') {
        // Several views need the same seed. Do not let each queue another blocking OS prompt.
        seedTimeouts.set(store, { error, retryAt: now() + KEYCHAIN_TIMEOUT_BACKOFF_MS })
      }
    }
    throw error
  }
}

function derive(seed: Buffer, label: string): Buffer {
  return Buffer.from(hkdfSync('sha256', seed, Buffer.alloc(0), `adea-pi-device:${label}`, 32))
}

/**
 * The AES-256-GCM key that seals the machines this app paired directly
 * (direct-machines.ts). It comes from the device seed, which lives in the OS credential store, so
 * a copied data directory opens nothing on its own.
 */
export function deriveDirectMachinesKey(seed: Buffer): Buffer {
  return derive(seed, 'direct-machines-v1')
}

/**
 * The AES-256-GCM key that seals this machine's own provider keys (machine-provider-keys.ts),
 * which every workspace on the machine inherits.
 */
export function deriveMachineProviderKeysKey(seed: Buffer): Buffer {
  return derive(seed, 'machine-provider-keys-v1')
}

/**
 * The AES-256-GCM key that seals the signing keys Octy uses while this machine runs it
 * (octy-identity.ts).
 */
export function deriveOctyIdentityKey(seed: Buffer): Buffer {
  return derive(seed, 'octy-identity-v1')
}

/**
 * The key this machine names Octy's published results with (octy-machines.ts), so the same result
 * is one record at Adea without the name saying what was published.
 */
export function deriveResultRefKey(seed: Buffer): Buffer {
  return derive(seed, 'octy-result-ref-v1')
}

/**
 * The secret this machine names when it refreshes one signed-in credential, so that only this
 * machine can ask for a lost answer again (desktop-session-refresh.ts). It is the same after a
 * restart and is never saved.
 */
export function deriveRefreshRetryKey(
  seed: Buffer,
  session: Readonly<{ credential: string; sessionId: string }>
): string {
  return createHmac('sha256', derive(seed, 'desktop-refresh-retry-v1'))
    .update(JSON.stringify([session.sessionId, session.credential]))
    .digest('base64url')
}

/**
 * The AES-256-GCM key that seals the relay primary pins on Linux and Windows, where the keyring
 * store keeps no slot it did not set up at boot (relay-pin.ts `createRelayPinFileStore`).
 */
export function deriveRelayPinKey(seed: Buffer): Buffer {
  return derive(seed, 'relay-primary-pin-v1')
}

function rawPublic(key: KeyObject): string {
  const x = key.export({ format: 'jwk' }).x
  if (!x) throw new Error('PI_DEVICE_KEY_INVALID')
  return x
}

export function derivePiDeviceIdentity(seed: Buffer): PiDeviceIdentity {
  if (seed.byteLength !== 32) throw new Error('PI_DEVICE_SEED_INVALID')
  const signingSeed = derive(seed, 'signing-v1')
  const encryptionPrivateKey = derive(seed, 'encryption-v1')
  const signingKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8, signingSeed]),
    format: 'der',
    type: 'pkcs8',
  })
  const encryptionKey = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8, encryptionPrivateKey]),
    format: 'der',
    type: 'pkcs8',
  })
  const localServiceKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8, derive(seed, 'local-service-v1')]),
    format: 'der',
    type: 'pkcs8',
  })
  return Object.freeze({
    signingKey,
    signingPublicKey: rawPublic(createPublicKey(signingKey)),
    encryptionPublicKey: rawPublic(createPublicKey(encryptionKey)),
    hostSecret: derive(seed, 'host-secret-v1').toString('base64'),
    localServiceKey,
    localServicePublicKey: rawPublic(createPublicKey(localServiceKey)),
    contentKeySeed: derive(seed, 'content-key-v1').toString('base64url'),
    relaySecrets: Object.freeze({
      signingSeed: signingSeed.toString('base64url'),
      encryptionPrivateKey: encryptionPrivateKey.toString('base64url'),
    }),
  })
}
